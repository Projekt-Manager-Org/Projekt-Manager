/**
 * `scripts/recreate-db.mjs`, run as `npm run dev:e2e` and a worktree's
 * `npm run dev` run it: each start gets a new database, and no other is ever
 * dropped (#1441).
 */

import { execFile } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
// Named so that integration-globalsetup.ts removes them after a killed run.
const E2E_DB = `projekt_manager_test_${process.pid}_e2e`;
const WORKTREE_DB = `projekt_manager_test_${process.pid}_worktree`;
const OTHER_DB = `projekt_manager_test_${process.pid}_dev`;

function urlOf(database: string): string {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

async function query(database: string, sql: string): Promise<unknown[]> {
  const client = new pg.Client({ connectionString: urlOf(database) });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

const tablesIn = (database: string) =>
  query(database, `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);

async function listen(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}
const close = (server: Server) => new Promise((resolve) => server.close(resolve));

function recreate(env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['scripts/recreate-db.mjs'],
      { cwd: repoRoot, env: { PATH: process.env.PATH ?? '', ...env } },
      (_err, out, err) => resolve({ exitCode: child.exitCode ?? -1, output: `${out}\n${err}` }),
    );
  });
}

describe('#1441: the e2e or worktree database', { timeout: 30_000 }, () => {
  let ports: { PORT: string; VITE_DEV_PORT: string };

  beforeAll(async () => {
    const [api, vite] = [await listen(), await listen()];
    ports = { PORT: String(api.port), VITE_DEV_PORT: String(vite.port) };
    await Promise.all([close(api.server), close(vite.server)]);
  });

  beforeEach(async () => {
    for (const database of [E2E_DB, WORKTREE_DB, OTHER_DB]) {
      await query('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await query('postgres', `CREATE DATABASE "${database}"`);
      await query(database, 'CREATE TABLE left_by_another_branch ()');
    }
  });

  afterAll(async () => {
    for (const database of [E2E_DB, WORKTREE_DB, OTHER_DB]) {
      await query('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
  });

  it('is new, even while a database client is still connected to the old one', async () => {
    const client = new pg.Client({ connectionString: urlOf(E2E_DB) });
    client.on('error', () => {}); // the server ends this connection
    await client.connect();
    try {
      const { exitCode, output } = await recreate({ ...ports, DATABASE_URL: urlOf(E2E_DB) });
      expect(exitCode, output).toBe(0);
      expect(await tablesIn(E2E_DB)).toEqual([]);
    } finally {
      await client.end().catch(() => {});
    }
  });

  it('is new for the dev server of a worktree', async () => {
    const { exitCode, output } = await recreate({ ...ports, DATABASE_URL: urlOf(WORKTREE_DB) });
    expect(exitCode, output).toBe(0);
    expect(await tablesIn(WORKTREE_DB)).toEqual([]);
  });

  it('is created where none exists, as in CI', async () => {
    await query('postgres', `DROP DATABASE "${E2E_DB}"`);
    const { exitCode, output } = await recreate({ ...ports, DATABASE_URL: urlOf(E2E_DB) });
    expect(exitCode, output).toBe(0);
    expect(await tablesIn(E2E_DB)).toEqual([]);
  });

  it.each(['PORT', 'VITE_DEV_PORT'] as const)(
    'is left alone while a server of a killed run listens on %s',
    async (variable) => {
      const { server, port } = await listen();
      try {
        const { exitCode, output } = await recreate({
          ...ports,
          [variable]: String(port),
          DATABASE_URL: urlOf(E2E_DB),
        });
        expect(exitCode).toBe(1);
        expect(output).toContain(String(port));
        expect(await tablesIn(E2E_DB)).toHaveLength(1);
      } finally {
        await close(server);
      }
    },
  );

  it('is never one with another name', async () => {
    const { exitCode, output } = await recreate({ ...ports, DATABASE_URL: urlOf(OTHER_DB) });
    expect(exitCode).toBe(1);
    expect(output).toContain(OTHER_DB);
    expect(await tablesIn(OTHER_DB)).toHaveLength(1);
  });
});
