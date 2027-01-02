/**
 * Layer 2 backup service — Tier 1 verify-on-create + upload.
 *
 * Implements verification.md §15.22 AC-165, AC-166, AC-167, AC-174, AC-617, AC-618, AC-620,
 * AC-622, AC-344, AC-345, AC-366
 * and ADR-0020. This service:
 *
 *   0. Refuses a source without page checksums (AC-366) — without them
 *      storage corruption reads back silently and passes Tier 1.
 *   0a. Refuses a disk without room for the run's files (AC-913). They live
 *      in a private directory, gone before the outcome is recorded (AC-914).
 *   1. Computes the per-table manifest (row count + deterministic content
 *      checksum) inside a REPEATABLE READ read-only transaction. The
 *      checksum formula follows ADR-0020 §Decision verbatim so two runs
 *      on the same DB produce byte-equal manifests (AC-174).
 *   2. Exports that transaction's snapshot and runs `pg_dump -Fc
 *      --snapshot=<id>` inside it, so the dump and the manifest observe
 *      one DB state and an ordinary concurrent write cannot fake a
 *      Tier 1 mismatch (AC-344).
 *   3. Restores the dump into an ephemeral Postgres (spawned in-process
 *      via `initdb` + `postgres`, `ephemeralPg.ts`) and recomputes the manifest to
 *      verify Tier 1 — mismatch fails the run, no upload (AC-165).
 *   4. Encrypts the dump + the manifest JSON via an injected `encrypt`
 *      function (production wires `age -r $BACKUP_AGE_RECIPIENT`; tests inject
 *      a fake). An encryption failure fails the run (AC-167).
 *   5. Uploads `daily/<iso>.manifest.json.age`, then `daily/<iso>.dump.age`.
 *   6. Records the outcome — success or a failure at any step — via
 *      `recordBackupStatus`: the `meta_backup_status` row, then the
 *      status mirror carrying the same values (AC-617).
 *
 * Architecture layering (ARCHITECTURE.md § Architecture Overview): this service
 * orchestrates the repositories (`backupStatus`, `backupSnapshot`) and the
 * external-subprocess surface (pg_dump, age, initdb). Routes never call the
 * subprocesses directly.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Database, TransactionalDatabase } from '../db/connection.js';
import { runSubprocess } from './subprocessBound.js';
import { withWorkDir } from './backupWorkDir.js';
import { assertFreeSpace } from './freeSpace.js';
import {
  checksumTable,
  countTableRows,
  exportSnapshot,
  readDatabaseSize,
  setLocalTimeouts,
  setLocalTimeZoneUtc,
  showDataChecksums,
} from '../repositories/backupSnapshot.js';
import {
  updateBackupStatus,
  ensureBackupStatusRow,
  type BackupStatusRecord,
  type BackupStatusPatch,
} from '../repositories/backupStatus.js';
import { formatErrorChain } from '../format-error-chain.js';

// ---------------------------------------------------------------
// Public contract types
// ---------------------------------------------------------------

/** Per-table manifest keyed by table name. See ADR-0020 §Decision. */
export type Manifest = Record<string, { rowCount: number; checksum: string }>;

/**
 * Normalized shape written to the status-mirror object. Unlike
 * `BackupStatusRecord` which uses `undefined` for absent timestamps, the
 * mirror uses explicit `null` so the JSON-on-disk has stable keys and
 * can be round-tripped without ambiguity.
 */
export interface BackupStatusMirror {
  lastBackupAt: string | null;
  lastBackupOk: boolean;
  lastBackupError: string | null;
  lastDrillAt: string | null;
  lastDrillOk: boolean | null;
  lastDrillError: string | null;
  updatedAt: string;
}

/**
 * Upload surface consumed by the service, wired to the off-site store;
 * tests pass `makeStubUploader()` from the shared test harness.
 *
 * The `status` parameter of `putStatusMirror` is intentionally typed as
 * `unknown` to match the shared test harness's `BackupUploader` contract
 * (see `src/test/backupTestHarness.ts`) — this accommodates the storage
 * layer serializing an arbitrary payload shape. The runtime value is
 * always a `BackupStatusMirror`.
 */
export interface BackupUploader {
  /** Stores the content of `file` under `key`. */
  upload(key: string, file: string, contentType: string): Promise<void>;
  putStatusMirror(status: unknown): Promise<void>;
}

/** The slice of the upload surface a status write needs. */
export type StatusMirrorWriter = Pick<BackupUploader, 'putStatusMirror'>;

/**
 * Encryption surface. Reads `plainFile`, writes `cipherFile`.
 * Production: spawn `age -r $BACKUP_AGE_RECIPIENT`. Tests:
 * `fakeEncrypt` from `src/test/backupTestHarness.ts`.
 */
export type Encryptor = (plainFile: string, cipherFile: string) => Promise<void>;

/**
 * Dump source: writes the dump to `file`. Production spawns `pg_dump -Fc` on the DATABASE_URL
 * (`pgDumpSource`); tests pass a stand-in.
 *
 * `snapshotId` comes from `pg_export_snapshot()` on the still-open
 * manifest transaction. An implementation reading the DB MUST import it
 * so its view matches the source manifest (AC-344); one that fabricates
 * bytes may ignore it.
 *
 * Called while that transaction holds a pooled client, so an
 * implementation that checks out several clients of its own from the
 * same pool is a starvation risk. The production one is a subprocess
 * with its own connection.
 */
export type DumpSource = (snapshotId: string, file: string) => Promise<void>;

/**
 * Ephemeral-DB verify surface. Production: restore the dump into a
 * freshly-`initdb`'d Postgres and recompute the manifest there
 * (`ephemeralPgVerify`); tests pass a stand-in.
 */
export type VerifyManifestFn = (dumpFile: string) => Promise<Manifest>;

export interface RunBackupOptions {
  db: Database;
  uploader: BackupUploader;
  encrypt: Encryptor;
  /** Run timestamp. Defaults to `new Date()`. */
  now?: Date;
  /**
   * Test hook. Overrides how long the manifest transaction waits for a
   * table lock (AC-345). Defaults to `MANIFEST_LOCK_TIMEOUT_MS`. Exists
   * so the lock-contention path can be asserted in milliseconds instead
   * of parking a test for the production bound.
   */
  manifestLockTimeoutMs?: number;
  dumpSource: DumpSource;
  verifyManifest: VerifyManifestFn;
  /**
   * Test hook. Returns the source cluster's `data_checksums` setting
   * (AC-366). Defaults to reading it from `db`. The setting is fixed at
   * cluster init, so the off-case cannot be produced on a shared test
   * cluster any other way.
   */
  readDataChecksums?: () => Promise<string>;
}

export type BackupRunResult =
  | { ok: true; manifest: Manifest; uploadedKeys: { dump: string; manifest: string } }
  | { ok: false; error: string; failedTable?: string };

// ---------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------

/**
 * Every public table covered by the manifest. The PK spec is load-bearing
 * for AC-174 — row ordering inside the checksum is driven by the primary
 * key, and composite PKs (`project_workers`, `invoice_sequence`) carry
 * their full PK column list. The order of `pkColumns` is stable so the
 * `ORDER BY` is deterministic.
 *
 * The set is exported so a structural-guard test (backup-manifest-
 * coverage.test.ts) can assert it matches the `public` schema's full
 * BASE TABLE list at runtime — a new table added to `schema.ts` without
 * a matching entry here fails CI rather than silently weakening the
 * Layer 2 integrity claim.
 */
export const MANIFEST_TABLES: ReadonlyArray<{
  name: string;
  pkColumns: ReadonlyArray<string>;
}> = [
  { name: 'attachments', pkColumns: ['id'] },
  { name: 'audit_log', pkColumns: ['id'] },
  { name: 'company_profile', pkColumns: ['id'] },
  { name: 'customers', pkColumns: ['id'] },
  { name: 'data_exchange_job', pkColumns: ['id'] },
  { name: 'invoice_sequence', pkColumns: ['year', 'kind'] },
  { name: 'invoices', pkColumns: ['id'] },
  { name: 'meta_backup_status', pkColumns: ['singleton'] },
  { name: 'notification_rule', pkColumns: ['id'] },
  { name: 'project_messages', pkColumns: ['id'] },
  { name: 'project_storage_usage', pkColumns: ['project_id'] },
  { name: 'project_unread', pkColumns: ['user_id', 'project_id'] },
  { name: 'project_workers', pkColumns: ['project_id', 'user_id'] },
  { name: 'projects', pkColumns: ['id'] },
  { name: 'push_subscriptions', pkColumns: ['id'] },
  { name: 'sessions', pkColumns: ['id'] },
  { name: 'users', pkColumns: ['id'] },
];

/**
 * Compute the per-table manifest in a single REPEATABLE READ transaction
 * so every table is observed in the same snapshot. The checksum formula
 * is the ADR-0020 canonical one:
 *
 *   md5(string_agg(md5(row(t.*)::text), '' ORDER BY <pk>))
 *
 * `row(t.*)::text` serializes the row in a deterministic column order so
 * two runs on the same data yield byte-equal md5 inputs (AC-174). Null
 * `string_agg` (empty table) becomes the empty string before outer md5.
 */
export async function computeManifest(db: TransactionalDatabase): Promise<Manifest> {
  const manifest: Manifest = {};
  for (const table of MANIFEST_TABLES) {
    const rowCount = (await countTableRows(db, table.name)) ?? 0;
    const checksum = (await checksumTable(db, table.name, table.pkColumns)) ?? '';

    manifest[table.name] = { rowCount, checksum };
  }
  return manifest;
}

/**
 * How long anything in a run waits for a table lock before it gives up
 * (AC-345): the manifest transaction, `pg_dump` via
 * `--lock-wait-timeout`, and every other statement the runner issues via
 * the pool's session default (`createDatabase({ lockTimeoutMs })` in
 * `backup-runner.ts`).
 *
 * One constant on purpose. Both sides of the shared snapshot must
 * tolerate exactly the same amount of lock contention, or a contended
 * run fails at two unrelated bounds instead of one predictable one.
 */
export const LOCK_WAIT_TIMEOUT_MS = 30_000;

/**
 * Backstop for a manifest statement that is neither waiting on a lock
 * nor finishing. Deliberately far above any real scan — with 200,000
 * photos the largest took 172 s (#1495) — so that growth never
 * turns it into a de-facto performance budget that starts failing sound
 * backups.
 */
const MANIFEST_STATEMENT_TIMEOUT_MS = 5 * 60_000;

/** How long a run waits for a database to accept a connection (AC-345). */
export const DB_CONNECT_TIMEOUT_MS = 10_000;

/**
 * How long a run waits for the answer to any query before it takes the
 * database for dead (AC-345). Above `MANIFEST_STATEMENT_TIMEOUT_MS`, so a
 * database that still answers reports its own reason first.
 */
export const DB_QUERY_TIMEOUT_MS = MANIFEST_STATEMENT_TIMEOUT_MS + 60_000;

/**
 * Disk space a run or a drill needs, as a multiple of the database's size.
 * Measured at the peak: dump and restored copy 1.6; a drill also holds the
 * downloaded ciphertext, 2.2.
 */
const WORK_SPACE_FACTOR = 2.5;

/** AC-913: throws unless `dir` has room for the files of one run or drill. */
export async function assertWorkSpace(db: Database, dir: string): Promise<void> {
  const databaseBytes = await readDatabaseSize(db);
  await assertFreeSpace(dir, databaseBytes * WORK_SPACE_FACTOR);
}

/**
 * Execute a full Tier 1 backup run. See module header.
 */
export async function runBackup(opts: RunBackupOptions): Promise<BackupRunResult> {
  const now = opts.now ?? new Date();

  // Safety net: if the migration hasn't pre-seeded the row on this DB,
  // ensure it exists before the upsert path runs. Idempotent.
  await ensureBackupStatusRow(opts.db);

  // Recorded after the files are gone: a run that filled the disk could
  // not write its status row before.
  const result = await withWorkDir((dir) => produceBackup(opts, now, dir)).catch((err: unknown) =>
    fail(`setup: ${formatErrorChain(err)}`),
  );
  await recordBackupStatus(opts.db, opts.uploader, 'backup', {
    at: now.toISOString(),
    ok: result.ok,
    error: result.ok ? null : result.error,
  });
  return result;
}

function fail(error: string, failedTable?: string): BackupRunResult {
  return failedTable ? { ok: false, error, failedTable } : { ok: false, error };
}

/** The run itself, with its files in `dir`. Records nothing. */
async function produceBackup(
  opts: RunBackupOptions,
  now: Date,
  dir: string,
): Promise<BackupRunResult> {
  const dumpFile = path.join(dir, 'dump');
  const manifestFile = path.join(dir, 'manifest.json');
  const dumpCipherFile = `${dumpFile}.age`;
  const manifestCipherFile = `${manifestFile}.age`;

  // ---------------------------------------------------------------
  // Precondition: page checksums (AC-366) — see module header, step 0.
  // ---------------------------------------------------------------
  const checksums = await (
    opts.readDataChecksums ?? (async () => (await showDataChecksums(opts.db)) ?? 'unknown')
  )();
  if (checksums !== 'on') {
    return fail(
      `precondition: data checksums are ${checksums} on the source database — storage corruption would pass verification`,
    );
  }

  try {
    await assertWorkSpace(opts.db, dir);
  } catch (err) {
    return fail(`free-space: ${formatErrorChain(err)}`);
  }

  // ---------------------------------------------------------------
  // Source manifest + dump — one REPEATABLE READ snapshot, exported to
  // the dump so both observe the same DB state (AC-344). The
  // transaction has to outlive the dump: an exported snapshot is
  // importable only until the transaction that exported it ends.
  // ---------------------------------------------------------------
  let sourceManifest: Manifest;
  try {
    sourceManifest = await opts.db.transaction(
      async (tx) => {
        // Pin the transaction's session TimeZone to UTC. The manifest
        // checksum is `md5(row(t.*)::text)`, which serializes
        // `timestamptz` values through the session's TimeZone setting
        // — if the live `db` container's default ever drifts from UTC
        // (or if this function is ever invoked from a process whose
        // libpq client picked up a non-UTC default), the source
        // manifest would silently diverge from the ephemeral verify
        // side (which is pinned to UTC in `ephemeralPg.ts`). `SET
        // LOCAL` scopes the change to this transaction so we never
        // leak a TimeZone mutation back to the pooled connection.
        await setLocalTimeZoneUtc(tx);

        // AC-345: bound this transaction's own waits, not just the
        // subprocesses it starts. `computeManifest` takes ACCESS SHARE
        // on every manifest table; an ACCESS EXCLUSIVE holder (deploy
        // migration, VACUUM FULL, REINDEX) blocks it indefinitely, which
        // parks the tick — and croner's `protect: true` then suppresses
        // every later run. That is the same silent outage the subprocess
        // bound exists to prevent, reached through the database instead
        // of through a subprocess.
        //
        // `lock_timeout` is the precise instrument: it fires only on
        // lock contention, so a legitimately slow scan on a grown
        // dataset is never failed merely for being slow.
        // `statement_timeout` is the coarse backstop for a wait that is
        // neither a lock nor making progress; sized far above any real
        // manifest scan so it stays a backstop rather than a budget.
        //
        // Neither bounds the dump. `statement_timeout` does not run
        // while the transaction sits idle awaiting `pg_dump` — that gap
        // is what `boundRuntime` covers.
        //
        // `set_config(..., is_local => true)` rather than `SET LOCAL`:
        // `SET` is parsed before parameter binding, so it cannot take a
        // placeholder, and building it by interpolation would put a
        // number into raw SQL for no gain.
        await setLocalTimeouts(
          tx,
          opts.manifestLockTimeoutMs ?? LOCK_WAIT_TIMEOUT_MS,
          MANIFEST_STATEMENT_TIMEOUT_MS,
        );

        // A REPEATABLE READ transaction keeps one snapshot for its whole
        // lifetime, so what is exported here and what `computeManifest`
        // reads below are the same view by construction — the order of
        // the two is free.
        const snapshotId = await exportSnapshot(tx);
        if (!snapshotId) {
          throw new Error('pg_export_snapshot() returned no snapshot id');
        }

        const manifest = await computeManifest(tx);

        // Awaited inside the transaction on purpose. Committing once the
        // dump is merely spawned would race its `SET TRANSACTION
        // SNAPSHOT`, and there is no clean signal for "the dump has
        // attached" short of polling `pg_stat_activity`.
        //
        // Cost: this holds the cluster's xmin horizon back until the
        // dump finishes. `pg_dump` pins it for its own duration either
        // way; the fix only extends that pin backwards across the
        // manifest scan.
        await opts.dumpSource(snapshotId, dumpFile);
        return manifest;
      },
      {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      },
    );
  } catch (err) {
    return fail(`source-capture: ${formatErrorChain(err)}`);
  }

  // ---------------------------------------------------------------
  // Tier 1 verify.
  // ---------------------------------------------------------------
  let restoreManifest: Manifest;
  try {
    restoreManifest = await opts.verifyManifest(dumpFile);
  } catch (err) {
    return fail(`verify: ${formatErrorChain(err)}`);
  }

  const mismatch = firstDivergingTable(sourceManifest, restoreManifest);
  if (mismatch) {
    // AC-165: no artifact upload. The status row carries the cue.
    return fail(`tier-1-mismatch on ${mismatch}`, mismatch);
  }

  // ---------------------------------------------------------------
  // Encrypt + upload. Encryption failure = no artifact upload (AC-167).
  // ---------------------------------------------------------------
  try {
    await opts.encrypt(dumpFile, dumpCipherFile);
    await fs.writeFile(manifestFile, JSON.stringify(sourceManifest));
    await opts.encrypt(manifestFile, manifestCipherFile);
  } catch (err) {
    return fail(`encrypt: ${formatErrorChain(err)}`);
  }

  const iso = now.toISOString();
  const dumpKey = `daily/${iso}.dump.age`;
  const manifestKey = `daily/${iso}.manifest.json.age`;

  // The dump last: the newest dump is "the latest backup" to the drill and
  // `fetch latest`, so it must never be there without its manifest.
  try {
    await opts.uploader.upload(manifestKey, manifestCipherFile, 'application/octet-stream');
    await opts.uploader.upload(dumpKey, dumpCipherFile, 'application/octet-stream');
  } catch (err) {
    return fail(`upload: ${formatErrorChain(err)}`);
  }

  return {
    ok: true,
    manifest: sourceManifest,
    uploadedKeys: { dump: dumpKey, manifest: manifestKey },
  };
}

/** The status a backup run or a drill records about itself. */
export interface CycleOutcome {
  /** ISO 8601 run timestamp. */
  at: string;
  ok: boolean;
  /** Failure cue; `null` on success. */
  error: string | null;
}

/**
 * Write the status row, then the status mirror with the row's values
 * (AC-617). Every status write — backup or drill — goes through here,
 * and touches only the writing cycle's fields plus `mirrorError` (AC-370).
 *
 * The mirror write's outcome goes to `mirrorError`, never to the cycle's
 * error field: a failure sets it (AC-618), a success clears it (AC-622).
 * That follow-up row write is not mirrored. Artifacts already uploaded
 * stay (lock window) — the verdict stands.
 */
export async function recordBackupStatus(
  db: Database,
  mirror: StatusMirrorWriter,
  cycle: 'backup' | 'drill',
  outcome: CycleOutcome,
): Promise<void> {
  const errorPatch = (error: string | null): BackupStatusPatch =>
    cycle === 'backup' ? { lastBackupError: error } : { lastDrillError: error };
  const status = await updateBackupStatus(db, {
    ...(cycle === 'backup'
      ? { lastBackupAt: outcome.at, lastBackupOk: outcome.ok }
      : { lastDrillAt: outcome.at, lastDrillOk: outcome.ok }),
    ...errorPatch(outcome.error),
  });
  try {
    await mirror.putStatusMirror(toMirror(status));
  } catch (err) {
    await updateBackupStatus(db, { mirrorError: formatErrorChain(err) });
    return;
  }
  if (status.mirrorError !== undefined) {
    await updateBackupStatus(db, { mirrorError: null });
  }
}

// ---------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------

/**
 * First table, in name order, whose row count or checksum differs, or
 * that only one side has. Name order makes the reported table
 * deterministic across runs.
 */
export function firstDivergingTable(source: Manifest, restore: Manifest): string | null {
  const allTables = new Set([...Object.keys(source), ...Object.keys(restore)]);
  for (const table of [...allTables].sort()) {
    const s = source[table];
    const r = restore[table];
    if (!s || !r) return table;
    if (s.rowCount !== r.rowCount) return table;
    if (s.checksum !== r.checksum) return table;
  }
  return null;
}

/**
 * Convert a `BackupStatusRecord` into the explicit-null mirror shape. Keeps
 * the mirror object's JSON stable across runs — same keys always
 * present, never a mix of missing / null. `mirrorError` is left out:
 * the object would describe its own write (data-model.md §5.9).
 *
 * Both error fields are cut to their stage cue — the text before the first `:`,
 * which this module and the drill write as fixed strings. The detail
 * after it can echo subprocess stderr, and `pg_restore` stderr can
 * quote row contents; the mirror is plaintext off-site (ADR-0020:
 * destination is untrusted). The DB row keeps the full text (data-model.md §5.9).
 */
function toMirror(status: BackupStatusRecord): BackupStatusMirror {
  return {
    lastBackupAt: status.lastBackupAt ?? null,
    lastBackupOk: status.lastBackupOk,
    lastBackupError: stageCue(status.lastBackupError),
    lastDrillAt: status.lastDrillAt ?? null,
    lastDrillOk: status.lastDrillOk,
    lastDrillError: stageCue(status.lastDrillError),
    updatedAt: status.updatedAt,
  };
}

function stageCue(error: string | undefined): string | null {
  return error?.split(':', 1)[0] ?? null;
}

// ---------------------------------------------------------------
// Production wiring for pg_dump + age + ephemeral Postgres.
//
// These are exported so the production entry point (a small bin/backup
// CLI owned by the infra stream) can wire them. Tests do not exercise
// these paths directly — they're thin wrappers over the platform
// binaries and offer no behavior worth unit-testing. The contract is:
// "a non-zero exit code maps to a typed failure, never an untyped throw".
// ---------------------------------------------------------------

/**
 * `pg_dump`'s share of `LOCK_WAIT_TIMEOUT_MS`, rendered for
 * `--lock-wait-timeout`. Milliseconds — the one format every server
 * version accepts.
 *
 * Bounded on purpose, and load-bearing. The manifest transaction holds
 * ACCESS SHARE on every table while it waits for the dump, so an ACCESS
 * EXCLUSIVE request arriving in that window (deploy migration, VACUUM
 * FULL, REINDEX, TRUNCATE) queues behind it — and pg_dump's own ACCESS
 * SHARE then queues behind that. Postgres documents this exact shape as
 * "a classic deadlock situation", but the cycle closes through this
 * process rather than the DB, so the deadlock detector never sees it.
 * Unbounded, pg_dump waits forever, the transaction never commits, and
 * croner's `protect: true` suppresses every later tick — a silent,
 * permanent backup outage. Failing is the cheap outcome: the run is
 * recorded failed and the next tick retries.
 */
const PG_DUMP_LOCK_WAIT_TIMEOUT_MS = LOCK_WAIT_TIMEOUT_MS;

/**
 * Wall-clock bound for `pg_dump` specifically, tighter than the shared
 * `SUBPROCESS_TIMEOUT_MS`.
 *
 * The dump is the only subprocess a run awaits *inside* an open
 * transaction, so this value is not just "how late may the tick be" — it
 * is also the ceiling on how long the manifest transaction stays open,
 * and therefore on how long the run pins the cluster's xmin horizon
 * (blocking vacuum) and holds ACCESS SHARE on every table (blocking
 * DDL). Every other bounded subprocess costs only the tick.
 *
 * `--lock-wait-timeout` already covers the contended case, so this fires
 * only when the dump hangs for a reason Postgres cannot see — a network
 * black hole to the `db` container, say. Five minutes is ample — a dump
 * with 200,000 photos took about one (#1495) — while keeping a wedged
 * run's collateral to minutes rather than a quarter of an hour.
 */
const PG_DUMP_TIMEOUT_MS = 5 * 60_000;

/**
 * argv for the production dump. `--snapshot` makes pg_dump read the
 * manifest transaction's snapshot instead of taking its own (AC-344);
 * the id is an opaque token from `pg_export_snapshot()`, passed as an
 * argv element — no shell, so no interpolation surface.
 *
 * Split out of `pgDumpSource` so a test can pin both flags without
 * spawning the binary: drop either one and the failure is silent, with
 * every DB-level test still green.
 */
export function pgDumpArgs(snapshotId: string): string[] {
  return ['-Fc', `--snapshot=${snapshotId}`, `--lock-wait-timeout=${PG_DUMP_LOCK_WAIT_TIMEOUT_MS}`];
}

/**
 * Production dump source: spawn `pg_dump` with discrete libpq env
 * vars (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE) parsed from
 * DATABASE_URL. Never shell-interpolates the connection string — args
 * stay empty of credentials AND we deliberately do NOT forward
 * DATABASE_URL itself into the subprocess env. Rationale: when libpq
 * hits a connection error it echoes the full conninfo it tried; if the
 * conninfo came from DATABASE_URL the password appears in that echo,
 * which bubbles up through stderr into `lastBackupError` on the status row,
 * which carries no credential (AC-620). Discrete vars are read natively by
 * libpq and their values do not appear in the error surface.
 */
export function pgDumpSource(databaseUrl: string): DumpSource {
  return (snapshotId, file) => {
    const pg = parsePgEnv(databaseUrl);
    // Start from a clean env that strips DATABASE_URL and legacy PG*
    // values (which might hold a previous password). Only forward
    // PATH-like basics the child needs.
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.DATABASE_URL;
    Object.assign(childEnv, pg);
    const args = [...pgDumpArgs(snapshotId), `--file=${file}`];
    return runSubprocess({ cmd: 'pg_dump', args, env: childEnv }, 'pg_dump', {
      timeoutMs: PG_DUMP_TIMEOUT_MS,
      sanitizeSubstrings: [pg.PGPASSWORD].filter(
        (s): s is string => typeof s === 'string' && s.length > 0,
      ),
    });
  };
}

/**
 * Parse a `postgresql://user:password@host:port/dbname` URL into discrete
 * libpq env vars. Throws on a malformed URL — the caller should catch
 * and route the failure into a typed `BackupRunResult.error`.
 *
 * Only the libpq-relevant subset is extracted; additional query-string
 * parameters (sslmode, options) are ignored here because the current
 * deployment topology does not use them. If that changes, expand this
 * parser rather than plumbing DATABASE_URL through.
 */
export function parsePgEnv(databaseUrl: string): {
  PGHOST: string;
  PGPORT: string;
  PGUSER: string;
  PGPASSWORD: string;
  PGDATABASE: string;
} {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error('DATABASE_URL must use postgresql:// scheme');
  }
  const database = url.pathname.replace(/^\//, '');
  return {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: database,
  };
}

/**
 * Production encryption: `age -r <recipient>`. The recipient
 * is a public key — safe to embed in container env. Identity material
 * (private) is NEVER read here; decryption lives in `backup-drill.ts`.
 */
export function ageEncrypt(recipient: string): Encryptor {
  if (!recipient) {
    // Fail fast — do NOT fall back to plaintext. Refuse-to-serve semantics
    // per CLAUDE.md "Data integrity, security and quality defaults are
    // the baseline, not open questions".
    throw new Error('BACKUP_AGE_RECIPIENT is empty — refusing to produce plaintext artifacts');
  }
  return (plainFile, cipherFile) =>
    runSubprocess({ cmd: 'age', args: ['-r', recipient, '-o', cipherFile, plainFile] }, 'age');
}
