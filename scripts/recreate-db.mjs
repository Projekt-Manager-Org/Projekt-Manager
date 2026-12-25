/**
 * Gives each Playwright run and each start of a worktree's dev server a new
 * database (#1441): checkouts with different schemas share it, and nothing of
 * an earlier run is left in it.
 *
 * Runs before the servers start. For e2e that rules out Playwright's
 * `globalSetup`: that runs after they are up, and Fastify migrates the
 * database when it starts.
 *
 * Servers that outlive a killed start still use the database, so a taken port
 * stops this script before it touches anything. Playwright's own check only
 * notices when Vite and Fastify have both survived.
 */

import { once } from 'node:events';
import { createServer } from 'node:net';
import pg from 'pg';

const DISPOSABLE_DATABASE_NAME = /^\w+_(e2e|worktree)$/;

function refuse(reason) {
  console.error(`Refusing to recreate the database: ${reason}`);
  process.exit(1);
}

async function isFree(port) {
  const probe = createServer().listen(port, '127.0.0.1');
  try {
    await once(probe, 'listening');
  } catch (err) {
    if (err.code === 'EADDRINUSE') return false;
    throw err;
  }
  probe.close();
  return true;
}

const { DATABASE_URL } = process.env;
if (!URL.canParse(DATABASE_URL)) refuse('DATABASE_URL is not a valid URL');
const url = new URL(DATABASE_URL);
const database = url.pathname.slice(1);
if (!DISPOSABLE_DATABASE_NAME.test(database)) {
  refuse(`the name "${database}" ends in neither _e2e nor _worktree`);
}

for (const variable of ['PORT', 'VITE_DEV_PORT']) {
  const port = Number(process.env[variable]);
  if (!port) refuse(`${variable} is not set`);
  if (!(await isFree(port))) {
    refuse(`port ${port} is taken by a server of a killed start or of another checkout`);
  }
}

url.pathname = '/postgres';
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  // FORCE disconnects clients such as an IDE's database view.
  await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${database}"`);
} finally {
  await client.end();
}
