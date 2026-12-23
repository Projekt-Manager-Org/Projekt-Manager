/**
 * Layer 2 backup CLI entry point.
 *
 * Subcommands:
 *   node /app/dist/server/backup-runner.js schedule
 *     — Container entrypoint. Registers the cron schedule via croner
 *       (ADR-0020 §Decision) and runs forever as the container's main process. Replaces the
 *       former `dcron` + `scripts/backup/run-*.sh` shell layer (#199).
 *   node /app/dist/server/backup-runner.js run
 *     — One-shot manual backup cycle (operator-invoked).
 *   node /app/dist/server/backup-runner.js drill
 *     — One-shot manual Tier 2 drill (operator-invoked).
 *   node /app/dist/server/backup-runner.js list | fetch | verify
 *     — Operator subcommands for the workstation drill and a restore
 *       (`services/backupOperator.ts`, #1241). No database, no app config.
 *
 * `schedule` probes the off-site store at startup (`probeBackupStorage`)
 * so a stale credential, an unlocked bucket (AC-800) or a key that can
 * destroy versions (AC-799) fails the deploy instead of a cron tick
 * hours later.
 *
 * Exit codes:
 *   0   ok; drill skipped (per AC-168 skip != failure)
 *   1   failed; env missing; unknown internal error; schedule startup probe failed
 *   2   usage error (unknown subcommand, bad argument, missing storage value
 *       for an operator subcommand)
 *
 * `schedule` does not exit under normal operation — it runs until
 * SIGTERM/SIGINT, then drains in-flight ticks and exits 0.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cron } from 'croner';
import { backupStorageEnvRuntime, validateEnvRuntime, type Env } from './config/env.js';
import { featureStatus } from './config/features.js';
import { createDatabase, type Database } from './db/connection.js';
import {
  runBackup,
  pgDumpSource,
  ageEncrypt,
  DB_CONNECT_TIMEOUT_MS,
  DB_QUERY_TIMEOUT_MS,
  LOCK_WAIT_TIMEOUT_MS,
  type BackupUploader,
  type DumpSource,
  type StatusMirrorWriter,
  type Encryptor,
  type VerifyManifestFn,
} from './services/backup.js';
import { runDrill } from './services/backup-drill.js';
import {
  OPERATOR_SUBCOMMANDS,
  OPERATOR_USAGE,
  runOperatorCommand,
} from './services/backupOperator.js';
import { boundRuntime, writeStdin } from './services/subprocessBound.js';
import { ephemeralPgVerify } from './services/ephemeralPg.js';
import {
  createBackupUploader,
  createBackupDownloader,
  type BackupDownloader,
  type BackupStorageConfig,
} from './services/backupStorage.js';
import { probeBackupStorage } from './services/backupStorageProbe.js';
import { formatErrorChain } from './format-error-chain.js';

/**
 * Re-exported so the shipped bundle exposes it.
 *
 * `build:server` esbuilds this file with `--bundle`, so the image holds
 * one `dist/server/backup-runner.js` and no per-module files — there is no
 * `services/ephemeralPg.js` to import inside the container. The Tier 1
 * container round-trip (`scripts/backup/verify-tier1-artifact.mjs`, #301)
 * drives the real `initdb` / `pg_restore` path, which exists only in that
 * image, so it needs a handle on this function from the bundle.
 *
 * Same reason `buildScheduleJobs` below is exported: this
 * file is the only entry point into the backup surface, so anything a test
 * must reach has to be reachable through it. Importing this module has no
 * side effects — `main()` runs only under the `import.meta.url` guard at
 * the bottom.
 */
export { ephemeralPgVerify };

const USAGE =
  'usage: backup-runner <run|drill|schedule|list|fetch|verify|--help>\n' +
  '  run                        — execute one Layer 2 backup cycle (pg_dump + Tier 1 verify + encrypt + upload)\n' +
  '  drill                      — execute one Tier 2 drill (download + decrypt + verify against manifest)\n' +
  '  schedule                   — register the cron schedule and run forever (container entrypoint)\n' +
  OPERATOR_USAGE;

async function main(): Promise<number> {
  const subcommand = process.argv[2];

  if (subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  // Before env validation: the operator subcommands run with only the
  // storage values (or none), not the app's full configuration.
  if ((OPERATOR_SUBCOMMANDS as readonly string[]).includes(subcommand ?? '')) {
    return runOperatorCommand(process.argv.slice(2), {
      env: backupStorageEnvRuntime(),
      downloader: createBackupDownloader,
      verifyManifest: ephemeralPgVerify(),
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    });
  }

  // Fail early on an unknown subcommand — a typo at the container entry
  // should be obvious, not silently tracked as "success".
  if (subcommand !== 'run' && subcommand !== 'drill' && subcommand !== 'schedule') {
    process.stderr.write(USAGE);
    return 2;
  }

  // Env validation — reuses the app's schema. The backup-specific keys
  // are declared there with the right defaults (BACKUP_AGE_IDENTITY_PATH etc.).
  const env = validateEnvRuntime();
  const backup = backupConfigFromEnv(env);

  if (subcommand === 'run') return runSubcommand(env, backup);
  if (subcommand === 'drill') return drillSubcommand(env, backup);
  return scheduleSubcommand(env, backup);
}

/** The pool of `run`, `drill` and `schedule`, bounded in every wait (AC-345). */
export function openBackupDatabase(connectionString: string): ReturnType<typeof createDatabase> {
  return createDatabase({
    connectionString,
    lockTimeoutMs: LOCK_WAIT_TIMEOUT_MS,
    connectTimeoutMs: DB_CONNECT_TIMEOUT_MS,
    queryTimeoutMs: DB_QUERY_TIMEOUT_MS,
  });
}

// ---------------------------------------------------------------
// `run` — full Layer 2 cycle (one-shot)
// ---------------------------------------------------------------

async function runSubcommand(env: Env, backup: BackupConfig): Promise<number> {
  const { db, pool } = openBackupDatabase(env.DATABASE_URL);
  try {
    return await buildHandlers(env, backup, db).backupHandler();
  } finally {
    await shutdown(pool);
  }
}

// ---------------------------------------------------------------
// `drill` — Tier 2 verify-on-cycle (one-shot)
// ---------------------------------------------------------------

async function drillSubcommand(env: Env, backup: BackupConfig): Promise<number> {
  const { db, pool } = openBackupDatabase(env.DATABASE_URL);
  try {
    return await buildHandlers(env, backup, db).drillHandler();
  } finally {
    await shutdown(pool);
  }
}

// ---------------------------------------------------------------
// `schedule` — register cron jobs and run until SIGTERM/SIGINT
// ---------------------------------------------------------------

/**
 * Cron expressions for the four registered jobs — the schedule in
 * docs/ops/backup/overview.md.
 *
 * Times are Europe/Berlin local — croner reads `timezone:` and uses
 * the JS runtime's IANA `Intl` API. `node:22-alpine` bundles full ICU
 * + tzdata, so the OS-level `tzdata` apk package is no longer needed.
 * If the base image ever switches to a slim runtime without ICU,
 * croner will silently fall back to UTC and the schedule will drift
 * by an hour twice a year — see Dockerfile.backup for the guard.
 */
const SCHEDULES = {
  backupWeekday: '0 9,12,15,18,21 * * 1-5',
  backupWeekend: '0 12 * * 6,0',
  drillWeekday: '2 9,12,15,18,21 * * 1-5',
  drillWeekend: '2 12 * * 6,0',
} as const;

const SCHEDULE_TZ = 'Europe/Berlin';

export interface ScheduleHandlers {
  /** Resolves with the per-tick exit code (informational; not used by croner). */
  backupHandler: () => Promise<number>;
  drillHandler: () => Promise<number>;
}

/**
 * Build the four croner jobs the production schedule registers.
 * Exported so tests can assert pattern + TZ + dispatch wiring without
 * spinning up a real DB or object store.
 *
 * `protect: true` is croner's in-process equivalent of the former
 * `flock` in `run-backup.sh` — a tick that runs long blocks the next
 * tick from starting rather than queuing or racing. Pre-iteration-7
 * we used `flock -n` from bash; the semantics here are identical with
 * one fewer external dep.
 *
 * `mode: '5-part'` pins the parser to standard five-field cron format
 * (minute hour dom month dow). croner's default "auto" mode would also
 * accept it but pinning makes a stray space or typo fail loudly rather
 * than parse as a different layout.
 */
export function buildScheduleJobs(handlers: ScheduleHandlers): Cron[] {
  const common = { timezone: SCHEDULE_TZ, protect: true, mode: '5-part' as const };
  return [
    new Cron(
      SCHEDULES.backupWeekday,
      { ...common, name: 'backup-weekday' },
      // croner expects void | Promise<void>; the handlers return a
      // numeric exit code for the one-shot subcommands' sake. Throw
      // away the number here — the per-tick log line is the operator
      // signal in schedule mode.
      async () => {
        await handlers.backupHandler();
      },
    ),
    new Cron(SCHEDULES.backupWeekend, { ...common, name: 'backup-weekend' }, async () => {
      await handlers.backupHandler();
    }),
    new Cron(SCHEDULES.drillWeekday, { ...common, name: 'drill-weekday' }, async () => {
      await handlers.drillHandler();
    }),
    new Cron(SCHEDULES.drillWeekend, { ...common, name: 'drill-weekend' }, async () => {
      await handlers.drillHandler();
    }),
  ];
}

async function scheduleSubcommand(env: Env, backup: BackupConfig): Promise<number> {
  // Run BEFORE opening the DB pool so the failure mode on a bad
  // credential is a fast container restart, not a "pool open then
  // schedule never ticks" silent partial-startup.
  const { storage } = backup;
  try {
    await probeBackupStorage(storage);
  } catch (err) {
    process.stderr.write(`backup-runner: schedule: ${formatErrorChain(err)}\n`);
    return 1;
  }
  process.stdout.write(`backup-runner: schedule: storage ok bucket=${storage.bucket}\n`);

  const { db, pool } = openBackupDatabase(env.DATABASE_URL);

  const jobs = buildScheduleJobs(buildHandlers(env, backup, db));

  // Per-job next-tick log line — mirrors the spirit of dcron's NOTICE
  // wakeup lines so operators tailing `docker compose logs backup` can
  // confirm the schedule is loaded.
  for (const job of jobs) {
    const next = job.nextRun();
    process.stdout.write(
      `backup-runner: schedule: registered ${job.name ?? '<unnamed>'} next=${
        next?.toISOString() ?? 'none'
      }\n`,
    );
  }

  // Graceful shutdown — SIGTERM arrives from `docker stop` with a
  // 10s grace period before SIGKILL. Stop scheduling new ticks, wait
  // for in-flight ticks to drain (capped so we don't get SIGKILL'd
  // mid-pool-end), close the pool, exit cleanly.
  let shuttingDown = false;
  const stopAndExit = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`backup-runner: schedule: ${signal} received, draining\n`);
    for (const job of jobs) job.stop();
    const drainDeadline = Date.now() + 9000;
    while (jobs.some((j) => j.isBusy()) && Date.now() < drainDeadline) {
      await sleep(100);
    }
    await shutdown(pool);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stopAndExit('SIGTERM'));
  process.on('SIGINT', () => void stopAndExit('SIGINT'));

  // croner's internal setTimeout keeps the event loop alive; this
  // Promise never resolves. Process exits via `stopAndExit` above.
  return new Promise<number>(() => {});
}

// ---------------------------------------------------------------
// Per-tick handlers — shared by one-shot subcommands and schedule
// ---------------------------------------------------------------

/** Both cycles as production runs them: `run` and `drill` use one, `schedule` both. */
export function buildHandlers(env: Env, backup: BackupConfig, db: Database): ScheduleHandlers {
  return {
    backupHandler: createBackupHandler(buildBackupDeps(env, backup, db)),
    drillHandler: createDrillHandler(buildDrillDeps(env, backup, db)),
  };
}

export interface BackupHandlerDeps {
  db: Database;
  uploader: BackupUploader;
  dumpSource: DumpSource;
  verifyManifest: VerifyManifestFn;
  encrypt: Encryptor;
}

function buildBackupDeps(env: Env, backup: BackupConfig, db: Database): BackupHandlerDeps {
  return {
    db,
    uploader: createBackupUploader(backup.storage),
    dumpSource: pgDumpSource(env.DATABASE_URL),
    verifyManifest: ephemeralPgVerify(),
    encrypt: ageEncrypt(backup.recipient),
  };
}

/**
 * Wraps `runBackup` with the log lines + exit-code mapping the bash
 * `run-backup.sh` and dcron pipeline used to provide. Shared by the
 * one-shot `run` subcommand AND each schedule tick.
 *
 * Errors are caught and logged — schedule mode must survive a single
 * crashed tick rather than tear the container down. The one-shot path
 * returns the resulting non-zero exit code so cron-like callers can
 * still see "did this run succeed?" via process exit.
 */
export function createBackupHandler(deps: BackupHandlerDeps): () => Promise<number> {
  return async () => {
    try {
      const result = await runBackup({
        db: deps.db,
        uploader: deps.uploader,
        dumpSource: deps.dumpSource,
        verifyManifest: deps.verifyManifest,
        encrypt: deps.encrypt,
        now: new Date(),
      });
      if (result.ok) {
        process.stdout.write(
          `backup-runner: run ok dump=${result.uploadedKeys.dump} manifest=${result.uploadedKeys.manifest}\n`,
        );
        return 0;
      }
      process.stderr.write(
        `backup-runner: run failed reason=${JSON.stringify(result.error)}` +
          (result.failedTable ? ` failedTable=${result.failedTable}` : '') +
          '\n',
      );
      return 1;
    } catch (err) {
      process.stderr.write(`backup-runner: run unexpected error: ${formatErrorChain(err)}\n`);
      return 1;
    }
  };
}

interface DrillHandlerDeps {
  db: Database;
  uploader: StatusMirrorWriter;
  downloader: BackupDownloader;
  verifyManifest: VerifyManifestFn;
  identityPath: string;
}

function buildDrillDeps(env: Env, backup: BackupConfig, db: Database): DrillHandlerDeps {
  return {
    db,
    uploader: createBackupUploader(backup.storage),
    downloader: createBackupDownloader(backup.storage),
    verifyManifest: ephemeralPgVerify(),
    identityPath: env.BACKUP_AGE_IDENTITY_PATH,
  };
}

function createDrillHandler(deps: DrillHandlerDeps): () => Promise<number> {
  return async () => {
    try {
      // M5 audit finding: guard against an operator typo that would
      // point BACKUP_AGE_IDENTITY_PATH at a sensitive system file or escape
      // via `..` into the host FS. Refuse loudly rather than pass a
      // wild path through to `age -d -i`.
      assertIdentityPathUnderTmpfs(deps.identityPath);

      const result = await runDrill({
        db: deps.db,
        uploader: deps.uploader,
        identityPath: deps.identityPath,
        // Fetched inside runDrill, so a failed download is recorded on
        // the status row (AC-345) rather than escaping to the catch below.
        download: () => deps.downloader.downloadLatestDumpAndManifest(),
        decrypt: ageDecrypt,
        verifyManifest: deps.verifyManifest,
        now: new Date(),
      });

      if (result.outcome === 'ok') {
        process.stdout.write('backup-runner: drill ok\n');
        return 0;
      }
      if (result.outcome === 'skipped') {
        process.stdout.write(`backup-runner: drill skipped reason=${result.reason ?? 'unknown'}\n`);
        return 0;
      }
      process.stderr.write(
        `backup-runner: drill failed reason=${result.reason ?? 'unknown'}` +
          (result.mismatchedTable ? ` mismatchedTable=${result.mismatchedTable}` : '') +
          '\n',
      );
      return 1;
    } catch (err) {
      // `age -d` today does not echo the identity path, but a future
      // age release might. Scrub any literal substring matching the
      // tmpfs identity prefix before logging. Defense in depth.
      const scrubbed = formatErrorChain(err).replace(
        /\/run\/backup-key\/[^\s"'`]*/g,
        '<redacted-identity-path>',
      );
      process.stderr.write(`backup-runner: drill unexpected error: ${scrubbed}\n`);
      return 1;
    }
  };
}

// ---------------------------------------------------------------
// Env helpers
// ---------------------------------------------------------------

export interface BackupConfig {
  storage: BackupStorageConfig;
  recipient: string;
}

/**
 * The backup runs only while the feature manifest reports it enabled
 * (AC-230): one gate, `featureStatus`, for every subcommand. Throws with
 * the manifest's reason otherwise.
 */
export function backupConfigFromEnv(env: Env): BackupConfig {
  const status = featureStatus(env, 'backup');
  if (!status.enabled) {
    throw new Error(`backup is disabled: ${status.reason}`);
  }
  // featureStatus has checked that each value is a non-empty string.
  return {
    storage: {
      endpoint: env.BACKUP_STORAGE_ENDPOINT as string,
      bucket: env.BACKUP_STORAGE_BUCKET as string,
      accessKeyId: env.BACKUP_STORAGE_ACCESS_KEY as string,
      secretAccessKey: env.BACKUP_STORAGE_SECRET_KEY as string,
      region: env.BACKUP_STORAGE_REGION as string,
    },
    recipient: env.BACKUP_AGE_RECIPIENT as string,
  };
}

/** Prefix that BACKUP_AGE_IDENTITY_PATH must resolve under (M5 audit). */
const BACKUP_KEY_TMPFS_PREFIX = '/run/backup-key/';

function assertIdentityPathUnderTmpfs(identityPath: string): void {
  const resolved = path.resolve(identityPath);
  const underPrefix =
    resolved === BACKUP_KEY_TMPFS_PREFIX.slice(0, -1) ||
    resolved.startsWith(BACKUP_KEY_TMPFS_PREFIX);
  if (!underPrefix) {
    throw new Error(
      `BACKUP_AGE_IDENTITY_PATH must resolve under ${BACKUP_KEY_TMPFS_PREFIX} ` +
        `(got ${JSON.stringify(resolved)})`,
    );
  }
}

// ---------------------------------------------------------------
// age decrypt (spawns `age -d -i <identityPath>` on stdin)
// ---------------------------------------------------------------

export function ageDecrypt(ciphertext: Uint8Array, identityPath: string): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const child = spawn('age', ['-d', '-i', identityPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const bound = boundRuntime(child);
    const stdout: Uint8Array[] = [];
    const stderr: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(new Uint8Array(chunk));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk.toString('utf-8'));
    });
    child.once('error', (err) => {
      bound.release();
      reject(new Error(`age -d failed to spawn: ${formatErrorChain(err)}`));
    });
    child.once('close', (code) => {
      bound.release();
      // AC-345: a hung decrypt must fail the drill, not park the tick.
      if (bound.expired()) {
        reject(bound.error('age -d'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`age -d exited ${code}: ${stderr.join('').trim()}`));
        return;
      }
      const total = stdout.reduce((acc, c) => acc + c.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of stdout) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(out);
    });
    writeStdin(child, ciphertext);
  });
}

// ---------------------------------------------------------------
// Common
// ---------------------------------------------------------------

async function shutdown(pool: { end(): Promise<void> }): Promise<void> {
  try {
    await pool.end();
  } catch {
    // Best-effort cleanup. If we got here the runner is already exiting.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Only execute the CLI when invoked directly (`node backup-runner.js …`).
// Importing this file for unit tests must NOT kick off env validation
// or process.exit, otherwise the test runner dies on import.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`backup-runner: fatal: ${formatErrorChain(err)}\n`);
      process.exit(1);
    });
}
