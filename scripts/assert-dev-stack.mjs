/**
 * Refuses to start the dev or e2e server on the wrong data (#1377, #1441).
 *
 * DATABASE_URL and STORAGE_ENDPOINT must name ports published by containers
 * that were started from the main checkout. Compose labels each container
 * with the directory it was started from.
 *
 * The worktrees' database is for worktrees only, and only for the one that
 * holds the dev server slot (scripts/dev.sh). A worktree uses no other
 * database but the e2e one.
 *
 * Skipped in CI: one checkout per runner, and Postgres is a service
 * container, not a compose one.
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';

const TARGETS = [
  { variable: 'DATABASE_URL', service: 'db', containerPort: 5432 },
  { variable: 'STORAGE_ENDPOINT', service: 'storage', containerPort: 9000 },
];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'];
const WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';
// Written to .env by scripts/setup-checkout.sh.
const WORKTREE_DATABASE = 'projekt_manager_worktree';
const E2E_DATABASE_NAME = /_e2e$/;

if (process.env.CI) process.exit(0);

function run(command, ...args) {
  const stdio = ['ignore', 'pipe', 'inherit'];
  return execFileSync(command, args, { encoding: 'utf8', stdio }).trim();
}

const checkout = realpathSync(path.resolve(import.meta.dirname, '..'));
const mainCheckout = path.dirname(
  run('git', '-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
);
const isWorktree = checkout !== mainCheckout;

/** Host port of the main checkout's running container, or null. */
function publishedPort({ service, containerPort }) {
  const rows = run(
    'docker',
    'ps',
    `--filter=label=com.docker.compose.service=${service}`,
    `--format={{.ID}}\t{{.Label "${WORKING_DIR_LABEL}"}}`,
  );
  const container = rows
    .split('\n')
    .map((row) => row.split('\t'))
    .find(([, dir]) => dir === mainCheckout);
  return container
    ? run('docker', 'port', container[0], `${containerPort}/tcp`).split(':').at(-1)
    : null;
}

function databaseProblem(database) {
  if (!isWorktree) {
    return database === WORKTREE_DATABASE ? `DATABASE_URL names the worktrees' database` : null;
  }
  if (E2E_DATABASE_NAME.test(database)) return null;
  if (database !== WORKTREE_DATABASE) return `DATABASE_URL names ${database}, not a worktree's`;
  return process.env.WORKTREE_DEV_SLOT ? null : 'a worktree starts its server with `npm run dev`';
}

/** What is wrong with one address, or null. Never prints the credentials. */
function problem(target) {
  const { variable, service } = target;
  const value = process.env[variable];
  if (!value) return `${variable} is not set`;
  if (!URL.canParse(value)) return `${variable} is not a valid URL`;
  const { hostname, port, pathname } = new URL(value);
  const published = publishedPort(target);
  if (!published) return `${variable}: the \`${service}\` container is not running`;
  if (!LOOPBACK_HOSTS.includes(hostname) || port !== published) {
    return `${variable} names ${hostname}:${port}, \`${service}\` is on localhost:${published}`;
  }
  return service === 'db' ? databaseProblem(pathname.slice(1)) : null;
}

const problems = TARGETS.map(problem).filter(Boolean);
if (problems.length > 0) {
  console.error(
    [
      `Refusing to start in ${checkout}`,
      ...problems.map((p) => `  - ${p}`),
      `The stack is started with \`docker compose up -d\` in ${mainCheckout}.`,
      'If .env is missing, old or copied: remove it and run `scripts/setup-checkout.sh`.',
    ].join('\n'),
  );
  process.exit(1);
}
