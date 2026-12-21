/**
 * Refuses to start the dev or e2e server on another checkout's data (#1377).
 *
 * DATABASE_URL and STORAGE_ENDPOINT must name ports published by containers
 * that were started from this checkout. Compose labels each container with
 * the directory it was started from; a project name could be copied along
 * with `.env`.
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

if (process.env.CI) process.exit(0);

const checkout = realpathSync(path.resolve(import.meta.dirname, '..'));

function docker(...args) {
  const stdio = ['ignore', 'pipe', 'inherit'];
  return execFileSync('docker', args, { encoding: 'utf8', stdio }).trim();
}

function isThisCheckout(dir) {
  try {
    return realpathSync(dir) === checkout;
  } catch {
    return false; // the directory of a deleted checkout
  }
}

/** Host port of this checkout's running container, or null. */
function publishedPort({ service, containerPort }) {
  const rows = docker(
    'ps',
    `--filter=label=com.docker.compose.service=${service}`,
    `--format={{.ID}}\t{{.Label "${WORKING_DIR_LABEL}"}}`,
  );
  const own = rows
    .split('\n')
    .map((row) => row.split('\t'))
    .find(([, dir]) => dir && isThisCheckout(dir));
  return own ? docker('port', own[0], `${containerPort}/tcp`).split(':').at(-1) : null;
}

/** What is wrong with one address, or null. Never prints the credentials. */
function problem(target) {
  const { variable, service } = target;
  const value = process.env[variable];
  if (!value) return `${variable} is not set`;
  if (!URL.canParse(value)) return `${variable} is not a valid URL`;
  const { hostname, port } = new URL(value);
  const published = publishedPort(target);
  if (!published) return `${variable}: this checkout's \`${service}\` container is not running`;
  if (LOOPBACK_HOSTS.includes(hostname) && port === published) return null;
  return `${variable} names ${hostname}:${port}, this checkout's \`${service}\` is on localhost:${published}`;
}

const problems = TARGETS.map(problem).filter(Boolean);
if (problems.length > 0) {
  console.error(
    [
      `Refusing to start: not the stack of ${checkout}`,
      ...problems.map((p) => `  - ${p}`),
      'Start it with `docker compose up -d`. If .env is missing or was copied from another',
      'checkout, remove it and run `scripts/setup-checkout.sh` first.',
    ].join('\n'),
  );
  process.exit(1);
}
