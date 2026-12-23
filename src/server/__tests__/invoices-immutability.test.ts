/**
 * What the database itself guarantees about invoices, below the
 * services' own checks (raw SQL on purpose):
 *
 *   - AC-708: an issued or cancelled invoice is never changed or deleted
 *     (#1409), except issued → cancelled. ARCHITECTURE.md § Invoices
 *     Module: "Immutability backstop below the services".
 *   - data-model.md §5.15: the number format, and an issue date exactly
 *     on issued and cancelled rows (#561).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { seed } from '../seed.js';
import { createDatabase } from '../db/connection.js';
import type { Database } from '../db/connection.js';
import type pg from 'pg';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

const year = new Date().getFullYear();

interface PgErrorShape {
  code?: string;
  constraint?: string;
  message?: string;
}

describe('AC-708: the database keeps issued and cancelled invoices', () => {
  let db: Database;
  let pool: pg.Pool;
  let testProjectId: string;
  let issuedInvoiceId: string;

  async function insertInvoice(
    status: 'issued' | 'cancelled',
    value: number,
    projectId = testProjectId,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO invoices
        (id, project_id, status, number, issue_date, performance_date, tax_mode, profile)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, CURRENT_DATE, 'standard', 'zugferd-en16931')`,
      [id, projectId, status, `RE-${year}-${value}`],
    );
    return id;
  }

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    // Find any seeded project — pin the FK target.
    const projects = await db.execute(sql`SELECT id FROM projects LIMIT 1`);
    if (projects.rows.length === 0) {
      throw new Error('seed produced no projects');
    }
    testProjectId = (projects.rows[0] as { id: string }).id;

    issuedInvoiceId = await insertInvoice('issued', 9501);
  });

  afterAll(async () => {
    await pool.end();
  });

  // Read from the schema, so a column added without protection fails here.
  // `version` is reset instead of refused (data-model.md §6.4).
  it.each([
    ['of an issued invoice', 'issued', '', []],
    ['of a cancelled invoice', 'cancelled', '', []],
    [
      'along with marking it cancelled',
      'issued',
      `status = 'cancelled', `,
      ['updated_at', 'updated_by'],
    ],
  ] as const)(
    'refuses a direct UPDATE of any column %s',
    async (_case, status, flip, allowed: readonly string[]) => {
      const id = status === 'issued' ? issuedInvoiceId : await insertInvoice('cancelled', 9502);
      const other: Record<string, string> = {
        uuid: 'gen_random_uuid()',
        text: `'changed'`,
        date: `'2000-01-01'`,
        jsonb: `'{"changed": true}'`,
        'timestamp with time zone': `'2000-01-01'`,
      };
      const { rows } = await pool.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'invoices'
            AND column_name NOT IN ('status', 'version')`,
      );
      expect(rows.length).toBeGreaterThan(0);

      const accepted: string[] = [];
      for (const { column_name: column, data_type: type } of rows) {
        if (allowed.includes(column)) continue;
        expect(other[type], `no other value for ${column} (${type})`).toBeDefined();
        const code = await pool
          .query(`UPDATE invoices SET ${flip}${column} = ${other[type]} WHERE id = $1`, [id])
          .then(
            () => null,
            (err: PgErrorShape) => err.code,
          );
        // P0001: the protection itself, not another constraint.
        if (code !== 'P0001') accepted.push(`${column}: ${code}`);
      }
      expect(accepted).toEqual([]);
    },
  );

  it('refuses to turn an issued or cancelled invoice back', async () => {
    const cancelledId = await insertInvoice('cancelled', 9504);
    const set = (id: string, status: string) =>
      pool.query(`UPDATE invoices SET status = $2 WHERE id = $1`, [id, status]);
    await expect(set(issuedInvoiceId, 'draft')).rejects.toThrow();
    await expect(set(cancelledId, 'issued')).rejects.toThrow();
  });

  it('allows marking an issued invoice cancelled', async () => {
    const id = await insertInvoice('issued', 9503);

    // Same column set as `applyCancellationFlip`.
    await pool.query(
      `UPDATE invoices
          SET status = 'cancelled', updated_at = NOW(),
              updated_by = (SELECT id FROM users LIMIT 1)
        WHERE id = $1`,
      [id],
    );

    const after = await pool.query(`SELECT status FROM invoices WHERE id = $1`, [id]);
    expect((after.rows[0] as { status: string }).status).toBe('cancelled');
  });

  // #1409. The project case is the foreign key's cascade: no code path has to
  // name `invoices` to remove one.
  it.each([
    ['an issued invoice', 'issued', 'invoices', 9505],
    ['a cancelled invoice', 'cancelled', 'invoices', 9506],
    ['the project of an issued invoice', 'issued', 'projects', 9507],
  ] as const)('refuses to delete %s', async (_case, status, table, value) => {
    const project = await pool.query<{ id: string }>(
      `INSERT INTO projects (number, title, customer_id)
       SELECT $1, 'Löschschutz', id FROM customers LIMIT 1 RETURNING id`,
      [`DEL-${value}`],
    );
    const projectId = project.rows[0]!.id;
    const invoiceId = await insertInvoice(status, value, projectId);

    // P0001: the protection itself, not another constraint.
    await expect(
      pool.query(`DELETE FROM ${table} WHERE id = $1`, [
        table === 'invoices' ? invoiceId : projectId,
      ]),
    ).rejects.toMatchObject({ code: 'P0001' });

    const { rows } = await pool.query(`SELECT id FROM invoices WHERE id = $1`, [invoiceId]);
    expect(rows).toHaveLength(1);
  });
});

describe('the database refuses an invoice number of another format (data-model.md §5.15)', () => {
  let db: Database;
  let pool: pg.Pool;
  let testProjectId: string;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    const projects = await db.execute(sql`SELECT id FROM projects LIMIT 1`);
    testProjectId = (projects.rows[0] as { id: string }).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  async function insertWithNumber(number: string): Promise<void> {
    await pool.query(
      `INSERT INTO invoices
        (id, project_id, status, number, issue_date, performance_date, tax_mode, profile)
       VALUES ($1, $2, 'issued', $3, CURRENT_DATE, CURRENT_DATE, 'standard', 'zugferd-en16931')`,
      [crypto.randomUUID(), testProjectId, number],
    );
  }

  it('refuses a malformed number', async () => {
    await expect(insertWithNumber(`RE-${year}-1`)).rejects.toMatchObject({
      constraint: 'invoices_number_format',
    });
  });

  it('accepts a sequence value past 9999', async () => {
    await expect(insertWithNumber(`RE-${year}-12345`)).resolves.toBeUndefined();
  });
});

// data-model.md §5.15: `issueDate` is null in draft and set at issuance.
// Pin the CHECK by name: the fixture rows are otherwise valid, so a
// rejection from any other mechanism would hide a missing CHECK.
describe('invoices.issue_date is null on drafts and set on issued or cancelled rows (#561)', () => {
  let db: Database;
  let pool: pg.Pool;
  let testProjectId: string;

  beforeAll(async () => {
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await pool.query('SELECT 1');
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });

    const projects = await db.execute(sql`SELECT id FROM projects LIMIT 1`);
    testProjectId = (projects.rows[0] as { id: string }).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it.each([
    ['an issued row without issue_date', 'issued', `RE-${year}-9601`, null],
    ['a cancelled row without issue_date', 'cancelled', `RE-${year}-9602`, null],
    ['a draft with an issue_date', 'draft', null, `${year}-01-15`],
  ])('rejects INSERT of %s', async (_label, status, number, issueDate) => {
    let pgError: PgErrorShape | null = null;
    try {
      await pool.query(
        `INSERT INTO invoices
          (id, project_id, status, number, issue_date, performance_date,
           tax_mode, profile, issuer, recipient, lines, totals)
         VALUES ($1, $2, $3, $4, $5, CURRENT_DATE,
                 'standard', 'zugferd-en16931', '{}', '{}', '[]', '{}')`,
        [crypto.randomUUID(), testProjectId, status, number, issueDate],
      );
    } catch (err) {
      pgError = err as PgErrorShape;
    }
    expect(pgError?.code).toBe('23514');
    expect(pgError?.constraint).toBe('invoices_issue_date_required_when_not_draft');
  });
});
