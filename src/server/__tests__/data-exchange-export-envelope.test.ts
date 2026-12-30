/**
 * Integration tests: `data.json`, the business data of an export
 * (AC-583, data-model.md §5.8). Drives `ExportService` directly; the
 * archive around it is `data-exchange-export-archive.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { startApp, stopApp } from '../../test/api-helpers.js';
import { exportEnvelope, TEST_OWNER } from '../../test/data-exchange-helpers.js';
import { createDatabase, type Database } from '../db/connection.js';
import {
  attachments,
  companyProfile,
  customers,
  invoices,
  invoiceSequence,
  projectMessages,
  projects,
  projectWorkers,
  users,
} from '../db/schema.js';
import type pg from 'pg';

type Row = Record<string, unknown>;

/** Columns PostgreSQL stores as a calendar date; the archive carries `YYYY-MM-DD`. */
const DATE_ONLY = new Set(['plannedStart', 'plannedEnd', 'issueDate', 'performanceDate']);

/**
 * Per slot: its table and the columns §5.8 leaves out. Every other column
 * must be in the archive, so a new column fails here until it is exported or
 * left out on purpose.
 */
const SLOTS: Array<[slot: string, table: PgTable, leftOut: string[]]> = [
  ['users', users, ['passwordHash']],
  ['company_profile', companyProfile, ['singleton', 'version']],
  ['customers', customers, ['version']],
  ['projects', projects, []],
  ['project_workers', projectWorkers, ['createdAt']],
  ['project_messages', projectMessages, []],
  ['invoices', invoices, ['version']],
  ['invoice_sequence', invoiceSequence, []],
];

/** The tables the archive leaves out (ADR-0018 § Decision, "Content set"). */
const TABLES_LEFT_OUT = [
  'audit_log',
  'data_exchange_job',
  'meta_backup_status',
  'notification_rule',
  'project_storage_usage',
  'project_unread',
  'push_subscriptions',
  'sessions',
];

/** A database row as the archive writes it. */
function asArchived(row: Row, leftOut: string[]): Row {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([column]) => !leftOut.includes(column))
      .map(([column, value]) => {
        if (!(value instanceof Date)) return [column, value];
        const iso = value.toISOString();
        return [column, DATE_ONLY.has(column) ? iso.slice(0, 10) : iso];
      }),
  );
}

const sorted = (rows: Row[]): Row[] =>
  [...rows].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

describe('Export envelope (data.json)', () => {
  let db: Database;
  let pool: pg.Pool;

  beforeAll(async () => {
    await startApp();
    ({ db, pool } = createDatabase());
    // The seed leaves these empty; an empty field would not show a lost value.
    await db.execute(sql`
      UPDATE users SET email = 'gesetzt@example.de', last_login_at = '2026-02-03T04:05:06Z',
        created_by = id, updated_by = id, theme_preference = 'dark', push_muted = TRUE
      WHERE username = 'inhaber'`);
    await db.execute(sql`
      UPDATE company_profile SET accent_color = '#123', footer_text = 'Fußzeile',
        updated_by = (SELECT id FROM users WHERE username = 'inhaber')`);
    for (const table of ['customers', 'projects']) {
      await db.execute(sql`
        UPDATE ${sql.identifier(table)} SET notes = 'Notiz',
          created_by = (SELECT id FROM users WHERE username = 'inhaber'),
          updated_by = (SELECT id FROM users WHERE username = 'buero')`);
    }
    await db.execute(sql`UPDATE customers SET ust_id = 'DE246800001'`);
    await db.execute(sql`
      UPDATE projects SET estimated_value = 1234.50, planned_start = '2026-03-29',
        planned_end = '2026-10-25',
        site_address = '{"street": "Baustr. 1", "zip": "10115", "city": "Berlin"}'`);
    // The archive includes inactive users and archived projects.
    await db.execute(sql`UPDATE users SET active = FALSE WHERE username = 'arbeiter2'`);
    await db.execute(sql`
      UPDATE projects SET deleted = TRUE WHERE id = (SELECT id FROM projects ORDER BY id LIMIT 1)`);
    await db.execute(sql`
      UPDATE invoices SET created_by = (SELECT id FROM users WHERE username = 'inhaber'),
        updated_by = (SELECT id FROM users WHERE username = 'buero')
      WHERE status = 'draft'`);
  });

  afterAll(async () => {
    if (pool) await pool.end();
    await stopApp();
  });

  it('AC-577: exports for an owner who also holds worker', async () => {
    const envelope = await exportEnvelope({ ...TEST_OWNER, roles: ['owner', 'worker'] });
    expect(envelope.projects.length).toBeGreaterThan(0);
  });

  it('AC-583, AC-394: holds the documented slots and nothing else, no password hash among them', async () => {
    const envelope = await exportEnvelope();
    expect(Object.keys(envelope).sort()).toEqual(
      ['schema_version', 'exported_at', 'attachments', ...SLOTS.map(([slot]) => slot)].sort(),
    );
    expect(envelope.users.filter((u) => 'passwordHash' in u)).toEqual([]);
    expect(envelope.schema_version).toBe(7);
    expect(new Date(envelope.exported_at).toISOString()).toBe(envelope.exported_at);
  });

  it('AC-583: no table is missing from data.json unless left out on purpose', async () => {
    const { rows } = await db.execute<{ name: string }>(sql`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
    const archived = ['attachments', ...SLOTS.map(([, table]) => getTableName(table))];
    expect(rows.map((r) => r.name).sort()).toEqual([...archived, ...TABLES_LEFT_OUT].sort());
  });

  it.each(SLOTS)('AC-583: %s holds every row with every field', async (slot, table, leftOut) => {
    const stored = (await db.select().from(table)) as Row[];
    const exported = (await exportEnvelope())[slot as 'users'] as unknown as Row[];

    expect(sorted(exported)).toEqual(sorted(stored.map((row) => asArchived(row, leftOut))));

    // No field is empty in every row, or its loss would go unseen.
    const alwaysNull = Object.keys(exported[0]!).filter((f) => exported.every((r) => r[f] == null));
    expect(alwaysNull).toEqual([]);
  });

  it('AC-583: attachments holds every documented field', async () => {
    const projectId = (await exportEnvelope()).projects[0]!.id;
    const id = '3f0c1a52-7d7e-4c0b-9a55-0c2f6f1b7a11';
    await db.insert(attachments).values({
      id,
      projectId,
      status: 'ready',
      kind: 'binary',
      label: 'angebot',
      filename: 'angebot.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 111,
      ciphertextSizeBytes: 139,
      originalKey: `attachments/${projectId}/${id}.orig`,
      wrappedDek: Buffer.from('wrapped').toString('base64'),
      wrappedDekVersion: 2,
      createdAt: new Date('2026-02-03T04:05:06.000Z'),
      createdBy: (await exportEnvelope()).users[0]!.id,
    });

    const { attachments: exported, users: exportedUsers } = await exportEnvelope();

    expect(exported.filter((a) => a.id === id)).toEqual([
      {
        id,
        projectId,
        status: 'ready',
        kind: 'binary',
        label: 'angebot',
        fileName: 'angebot.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 111,
        createdAt: '2026-02-03T04:05:06.000Z',
        createdBy: exportedUsers[0]!.id,
      },
    ]);
  });
});
