/**
 * `backup-runner list | fetch | verify` — operator-side subcommands, run
 * inside the deployed backup image by `scripts/ops/drill-backup.sh` for
 * the workstation drill and a disaster-recovery restore (#1241).
 *
 * The workstation keeps only what must happen there: decrypting with the
 * operator's identity and `age`. Listing, downloading and checking run
 * here, on the production code: the downloader the drill uses, and
 * the drill's own artifact check (`backupArtifactCheck.ts`).
 *
 * No database and no app configuration: `list` and `fetch` read only
 * the storage values; `verify` reads only its two files.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage, type VerifyManifestFn } from './backup.js';
import { checkArtifact } from './backupArtifactCheck.js';
import {
  BACKUP_STEM_RE,
  type BackupDownloader,
  type BackupStorageConfig,
} from './backupStorage.js';

export interface OperatorDeps {
  /** The storage values, schema-parsed by the caller (`backupStorageEnvRuntime`). */
  env: Partial<Record<(typeof STORAGE_KEYS)[number], string>>;
  downloader: (config: BackupStorageConfig) => BackupDownloader;
  verifyManifest: VerifyManifestFn;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const OPERATOR_SUBCOMMANDS = ['list', 'fetch', 'verify'] as const;

export const OPERATOR_USAGE =
  '  list                       — print every backup timestamp, oldest first\n' +
  '  fetch <dir> [--ts <ts>]    — download the newest (or named) encrypted pair into <dir>\n' +
  '  verify <dump> <manifest>   — restore a decrypted dump and check it against its manifest\n';

const STORAGE_KEYS = [
  'BACKUP_STORAGE_ENDPOINT',
  'BACKUP_STORAGE_REGION',
  'BACKUP_STORAGE_BUCKET',
  'BACKUP_STORAGE_ACCESS_KEY',
  'BACKUP_STORAGE_SECRET_KEY',
] as const;

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

/** `argv` starts at the subcommand. Resolves to the process exit code. */
export async function runOperatorCommand(argv: string[], deps: OperatorDeps): Promise<number> {
  const [subcommand, ...args] = argv;
  try {
    if (subcommand === 'verify') return await verify(args, deps);
    const config = storageConfigFrom(deps);
    if (config === null) return EXIT_USAGE;
    if (subcommand === 'list') return await list(deps.downloader(config), deps);
    if (subcommand === 'fetch') return await fetch(args, deps.downloader(config), deps);
    deps.stderr(`backup-runner: unknown operator subcommand '${subcommand ?? ''}'\n`);
    return EXIT_USAGE;
  } catch (err) {
    deps.stderr(`backup-runner: ${subcommand} failed: ${errorMessage(err)}\n`);
    return EXIT_FAILED;
  }
}

async function verify(args: string[], deps: OperatorDeps): Promise<number> {
  const [dumpPath, manifestPath] = args;
  if (!dumpPath || !manifestPath || args.length !== 2) {
    deps.stderr('usage: backup-runner verify <dump> <manifest>\n');
    return EXIT_USAGE;
  }
  const [dump, manifest] = await Promise.all([readFile(dumpPath), readFile(manifestPath)]);
  const check = await checkArtifact(dump, manifest, deps.verifyManifest);
  if (check.ok) {
    deps.stdout('backup-runner: verify ok\n');
    return EXIT_OK;
  }
  deps.stderr(`backup-runner: verify failed: ${describeFailure(check)}\n`);
  return EXIT_FAILED;
}

function describeFailure(check: Exclude<Awaited<ReturnType<typeof checkArtifact>>, { ok: true }>) {
  switch (check.stage) {
    case 'manifest-unreadable':
      return 'manifest unreadable';
    case 'verify-not-wired':
      return 'verify hook missing';
    case 'verify':
      return `restore: ${check.message}`;
    case 'mismatch':
      return `mismatch on ${check.table}`;
  }
}

async function list(downloader: BackupDownloader, deps: OperatorDeps): Promise<number> {
  const stems = (await downloader.listStems()).sort();
  deps.stdout(stems.map((stem) => `${stem}\n`).join(''));
  return EXIT_OK;
}

async function fetch(
  args: string[],
  downloader: BackupDownloader,
  deps: OperatorDeps,
): Promise<number> {
  const [dir, flag, stem, ...rest] = args;
  const named = flag === '--ts';
  if (!dir || rest.length > 0 || (flag !== undefined && !named) || (named && !stem)) {
    deps.stderr('usage: backup-runner fetch <dir> [--ts <timestamp>]\n');
    return EXIT_USAGE;
  }
  if (named && !BACKUP_STEM_RE.test(stem!)) {
    deps.stderr('backup-runner: --ts must be a backup timestamp, e.g. 2026-04-17T02:00:12.345Z\n');
    return EXIT_USAGE;
  }

  const artifact = named
    ? await downloader.downloadDumpAndManifest(stem!)
    : await downloader.downloadLatestDumpAndManifest();
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${artifact.key}.dump.age`), artifact.dump);
  await writeFile(path.join(dir, `${artifact.key}.manifest.json.age`), artifact.manifest);
  deps.stdout(`${artifact.key}\n`);
  return EXIT_OK;
}

/** Names the first missing value; never echoes one. */
function storageConfigFrom(deps: OperatorDeps): BackupStorageConfig | null {
  const missing = STORAGE_KEYS.find((key) => !deps.env[key]);
  if (missing) {
    deps.stderr(`backup-runner: ${missing} is not set\n`);
    return null;
  }
  return {
    endpoint: deps.env.BACKUP_STORAGE_ENDPOINT!,
    bucket: deps.env.BACKUP_STORAGE_BUCKET!,
    accessKeyId: deps.env.BACKUP_STORAGE_ACCESS_KEY!,
    secretAccessKey: deps.env.BACKUP_STORAGE_SECRET_KEY!,
    region: deps.env.BACKUP_STORAGE_REGION!,
  };
}
