/**
 * Boot-time workflow-state guard (AC-96). A state removed from `STATE_KEYS`
 * alone leaves projects the `projects_valid_status` CHECK still accepts.
 * Each case recreates that inside a rolled-back transaction: drop the
 * CHECK, insert projects, run the guard.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { TransactionRollbackError } from 'drizzle-orm/errors';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { STATE_KEYS } from '../../config/stateConfig.js';
import { createDatabase, type Database } from '../db/connection.js';
import { customers, projects } from '../db/schema.js';
import { validateWorkflowStates } from '../workflow-state-guard.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const RETIRED_STATE = 'retired_state';

let db: Database;
let pool: ReturnType<typeof createDatabase>['pool'];

beforeAll(async () => {
  ({ db, pool } = createDatabase());
  await migrate(db, { migrationsFolder: path.resolve(here, '../db/migrations') });
});

afterAll(async () => {
  await pool.end();
});

/** The guard's rejection (or null) over the given projects; nothing persists. */
async function guardOutcome(rows: { status: string; deleted: boolean }[]): Promise<unknown> {
  let outcome: unknown = null;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE projects DROP CONSTRAINT projects_valid_status`);
      const [customer] = await tx
        .insert(customers)
        .values({ name: 'Workflow Guard Kunde' })
        .returning({ id: customers.id });
      await tx.insert(projects).values(
        rows.map((r, i) => ({
          number: `WSG-${i}`,
          title: 'workflow guard',
          customerId: customer!.id,
          status: r.status,
          deleted: r.deleted,
        })),
      );
      outcome = await validateWorkflowStates(tx).then(
        () => null,
        (err: unknown) => err,
      );
      tx.rollback();
    });
  } catch (err) {
    if (!(err instanceof TransactionRollbackError)) throw err;
  }
  return outcome;
}

describe('AC-96: start refuses projects in a state the configuration does not know', () => {
  it('passes when every project, archived included, is in a workflow state', async () => {
    const outcome = await guardOutcome([
      { status: STATE_KEYS[0], deleted: false },
      { status: STATE_KEYS[0], deleted: true },
    ]);
    expect(outcome).toBeNull();
  });

  it('refuses an active project in a removed state, naming the state', async () => {
    const outcome = await guardOutcome([{ status: RETIRED_STATE, deleted: false }]);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain(RETIRED_STATE);
  });

  it('refuses an archived project in a removed state', async () => {
    const outcome = await guardOutcome([{ status: RETIRED_STATE, deleted: true }]);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain(RETIRED_STATE);
  });
});

// Source-string pin, the pattern of assert-staging-durable.test.ts: start.ts
// self-invokes on import, so the boot wiring is checked as text.
describe('AC-96: start.ts runs the workflow-state guard before serving', () => {
  const stripped = readFileSync(path.resolve(here, '../start.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  it('awaits validateWorkflowStates(db) before listen()', () => {
    const guard = stripped.search(/\bawait\s+validateWorkflowStates\s*\(\s*db\s*\)/);
    const listen = stripped.search(/\.listen\s*\(/);
    expect(guard, 'await validateWorkflowStates(db) not found').toBeGreaterThanOrEqual(0);
    expect(listen, 'listen() call not found in start.ts').toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(listen);
  });
});
