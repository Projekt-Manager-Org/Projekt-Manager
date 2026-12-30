/**
 * Integration tests: `ImportService` loads the business data of an export
 * (`data.json`, data-model.md §5.8) into an empty database. Together with
 * `data-exchange-export-envelope.test.ts`, which compares the export with the
 * tables column by column, this shows that `data.json` is complete.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import type pg from 'pg';

import { startApp, stopApp } from '../../test/api-helpers.js';
import { exportEnvelope } from '../../test/data-exchange-helpers.js';
import { createDatabase, type Database } from '../db/connection.js';
import { withAuditLogRemoval } from '../db/auditLogRemoval.js';
import { users } from '../db/schema.js';
import { ImportService } from '../services/ImportService.js';
import { SCHEMA_VERSION, type Envelope } from '../../domain/dataExchange.js';

const PASSWORD_HASH = '$2b$10$DummyHashForFixture000000000000000000000000000000aa';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const OWNER = id(1);
const WORKER = id(2);
const CUSTOMER = id(11);
const PROJECT = id(21);
const ORIGINAL = id(31);
const STORNO = id(32);
const ABSCHLAG = id(33);

/**
 * Fills every column in at least one row and leaves the nullable ones empty in
 * another, so a value the load loses or invents shows. The empty fields of a
 * draft invoice are the seed's part.
 */
function buildEnvelope(): Envelope {
  const issuer = {
    companyName: 'Import Maler GmbH',
    address: { street: 'Importstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    iban: 'DE12 1000 0000 1234 5678 90',
    footerText: null,
  };
  const recipient = () => ({
    name: 'Import Kunde',
    address: { street: 'Kundenstr. 5', zip: '20095', city: 'Hamburg' },
    ustId: null,
  });
  /** 10 m² at `unitPrice` net, 19 %. */
  const amounts = (unitPrice: number) => ({
    lines: [
      {
        description: 'Wandfläche',
        quantity: 10,
        unit: 'm2',
        unitPrice,
        lineTotal: unitPrice * 10,
        taxRate: 19 as const,
      },
    ],
    totals: {
      perRate: [{ taxRate: 19 as const, netSubtotal: unitPrice * 10, taxAmount: unitPrice * 1.9 }],
      netGrandTotal: unitPrice * 10,
      taxGrandTotal: unitPrice * 1.9,
      grossGrandTotal: unitPrice * 11.9,
    },
  });
  const invoice = {
    projectId: PROJECT,
    performanceDate: '2026-01-14',
    taxMode: 'standard' as const,
    profile: 'zugferd-en16931' as const,
    issuer,
    createdBy: OWNER,
    updatedBy: WORKER,
  };
  /** 100 € received on `ABSCHLAG`; `sign` -1 on a Storno. */
  const deductions = (sign: 1 | -1) => [
    {
      invoiceId: ABSCHLAG,
      number: 'RE-2026-0002',
      issueDate: '2026-01-10',
      cancelled: false,
      received: 100,
      perRate: [{ taxRate: 19, net: sign * 84.03 }],
    },
  ];

  return {
    schema_version: SCHEMA_VERSION,
    exported_at: '2026-01-31T00:00:00.000Z',
    users: [
      {
        id: OWNER,
        username: 'imp-owner',
        displayName: 'Import Owner',
        roles: ['owner', 'worker'],
        email: 'imp-owner@example.de',
        active: true,
        themePreference: 'dark',
        pushMuted: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        lastLoginAt: '2026-01-03T04:05:06.000Z',
        // The only references that need not resolve: their users were deleted.
        createdBy: id(98),
        updatedBy: id(97),
      },
      {
        id: WORKER,
        username: 'imp-worker',
        displayName: 'Import Worker',
        roles: ['worker'],
        email: null,
        active: false,
        themePreference: 'light',
        pushMuted: false,
        createdAt: '2025-12-31T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        lastLoginAt: null,
        createdBy: null,
        updatedBy: null,
      },
    ],
    company_profile: [
      {
        id: id(5),
        ...issuer,
        accentColor: '#123',
        footerText: 'Fußzeile',
        defaultTaxMode: 'reverse_charge',
        updatedAt: '2026-01-03T00:00:00.000Z',
        updatedBy: OWNER,
      },
    ],
    customers: [
      {
        id: CUSTOMER,
        name: 'Import Kunde',
        phone: '0221-9000001',
        email: 'kunde@example.de',
        address: { street: 'Kundenstr. 5', zip: '20095', city: 'Hamburg' },
        ustId: 'DE246800001',
        notes: 'Notiz',
        createdAt: '2026-01-05T00:00:00.000Z',
        updatedAt: '2026-01-06T00:00:00.000Z',
        createdBy: OWNER,
        updatedBy: WORKER,
      },
      {
        id: id(12),
        name: 'Nur ein Name',
        phone: null,
        email: null,
        address: null,
        ustId: null,
        notes: null,
        createdAt: '2026-01-05T00:00:00.000Z',
        updatedAt: '2026-01-05T00:00:00.000Z',
        createdBy: null,
        updatedBy: null,
      },
    ],
    projects: [
      {
        id: PROJECT,
        number: '2026-IMP-1',
        title: 'Import Projekt',
        status: 'beauftragt',
        statusChangedAt: '2026-01-10T00:00:00.000Z',
        customerId: CUSTOMER,
        siteAddress: { street: 'Baustr. 1', zip: '10115', city: 'Berlin' },
        plannedStart: '2026-03-29',
        plannedEnd: '2026-10-25',
        estimatedValue: '1234.50',
        notes: 'Notiz',
        deleted: false,
        createdAt: '2026-01-10T00:00:00.000Z',
        updatedAt: '2026-01-11T00:00:00.000Z',
        createdBy: OWNER,
        updatedBy: WORKER,
      },
      {
        id: id(22),
        number: '2026-IMP-2',
        title: 'Archiviertes Projekt',
        status: 'anfrage',
        statusChangedAt: '2026-01-10T00:00:00.000Z',
        customerId: id(12),
        siteAddress: null,
        plannedStart: null,
        plannedEnd: null,
        estimatedValue: null,
        notes: null,
        deleted: true,
        createdAt: '2026-01-10T00:00:00.000Z',
        updatedAt: '2026-01-10T00:00:00.000Z',
        createdBy: null,
        updatedBy: null,
      },
    ],
    project_workers: [{ projectId: PROJECT, userId: WORKER }],
    project_messages: [
      {
        id: id(61),
        projectId: PROJECT,
        text: 'Gerüst steht.\n\n  Nordseite ist noch feucht. ',
        createdAt: '2026-01-12T06:42:00.000Z',
        createdBy: WORKER,
      },
      {
        id: id(62),
        projectId: id(22),
        text: '.',
        createdAt: '2026-01-11T06:42:00.000Z',
        createdBy: null,
      },
    ],
    invoices: [
      {
        ...invoice,
        ...amounts(25),
        id: ORIGINAL,
        type: 'final',
        deductions: deductions(1),
        status: 'cancelled',
        number: 'RE-2026-0001',
        issueDate: '2026-01-15',
        recipient: recipient(),
        cancellationOf: null,
        cancellationReason: null,
        renderedPdfBinaryDescriptorId: id(51),
        createdAt: '2026-01-15T00:00:00.000Z',
        updatedAt: '2026-01-16T00:00:00.000Z',
      },
      {
        ...invoice,
        ...amounts(20),
        id: ABSCHLAG,
        type: 'abschlag',
        deductions: [],
        status: 'issued',
        number: 'RE-2026-0002',
        issueDate: '2026-01-10',
        recipient: recipient(),
        cancellationOf: null,
        cancellationReason: null,
        renderedPdfBinaryDescriptorId: id(53),
        createdAt: '2026-01-10T00:00:00.000Z',
        updatedAt: '2026-01-10T00:00:00.000Z',
      },
      {
        ...invoice,
        ...amounts(-25),
        id: STORNO,
        type: 'final',
        deductions: deductions(-1),
        status: 'issued',
        number: 'ST-2026-0001',
        issueDate: '2026-01-20',
        recipient: recipient(),
        cancellationOf: ORIGINAL,
        cancellationReason: 'Tippfehler korrigiert',
        renderedPdfBinaryDescriptorId: id(52),
        createdAt: '2026-01-20T00:00:00.000Z',
        updatedAt: '2026-01-20T00:00:00.000Z',
      },
    ],
    invoice_sequence: [
      { year: 2026, kind: 'invoice', nextValue: 3, updatedAt: '2026-01-15T00:00:00.000Z' },
      { year: 2026, kind: 'storno', nextValue: 2, updatedAt: '2026-01-20T00:00:00.000Z' },
    ],
    attachments: [],
  };
}

describe('ImportService', () => {
  let db: Database;
  let pool: pg.Pool;
  /** The business data of the seeded database, before the first test empties it. */
  let seeded: Omit<Envelope, 'exported_at'>;

  beforeAll(async () => {
    await startApp();
    ({ db, pool } = createDatabase());
    seeded = await stored();
  });

  afterAll(async () => {
    if (pool) await pool.end();
    await stopApp();
  });

  beforeEach(async () => {
    await withAuditLogRemoval(db, (tx) =>
      tx.execute(sql`TRUNCATE users, customers, projects, invoice_sequence CASCADE`),
    );
  });

  const load = (envelope: Envelope) => new ImportService(db).import(envelope, PASSWORD_HASH);

  async function stored(): Promise<Omit<Envelope, 'exported_at'>> {
    const { exported_at: _exportedAt, ...data } = await exportEnvelope();
    return data;
  }

  /** The load must fail and leave nothing behind. */
  async function expectRefused(envelope: Envelope, reason: RegExp): Promise<void> {
    const before = await stored();
    await expect(load(envelope)).rejects.toThrow(reason);
    expect(await stored()).toEqual(before);
  }

  it('AC-583: the export of the seed, loaded into an empty database, gives the same export again', async () => {
    expect(seeded.invoices.map((i) => i.status)).toContain('draft');

    await load({ ...seeded, exported_at: new Date().toISOString() });

    // The files are not loaded, so the second export lists none.
    expect(await stored()).toEqual({ ...seeded, attachments: [] });
  });

  it('AC-583: loaded into an empty database, `data.json` gives the same `data.json` again', async () => {
    const envelope = buildEnvelope();
    // The Storno before its original: the order in the file does not matter.
    await load({ ...envelope, invoices: [...envelope.invoices].reverse() });

    const { exported_at: _exportedAt, ...archived } = envelope;
    expect(await stored()).toEqual(archived);
  });

  it('data-model.md §5.8: every user gets the given password, as the file holds none', async () => {
    await load(buildEnvelope());

    const rows = await db.select({ passwordHash: users.passwordHash }).from(users);
    expect(rows).toEqual([{ passwordHash: PASSWORD_HASH }, { passwordHash: PASSWORD_HASH }]);
  });

  it.each([SCHEMA_VERSION - 1, SCHEMA_VERSION + 1])(
    'ADR-0018: refuses schema version %i',
    async (version) => {
      await expectRefused({ ...buildEnvelope(), schema_version: version }, /schema version/);
    },
  );

  it('ADR-0018: refuses a database that already holds business data', async () => {
    await load(buildEnvelope());

    const other = buildEnvelope();
    other.users = other.users.map((u, n) => ({ ...u, id: id(71 + n), username: `anders-${n}` }));
    await expectRefused(other, /already holds business data/);
  });

  it('ADR-0018: loads all or nothing', async () => {
    const envelope = buildEnvelope();
    envelope.invoices[1]!.projectId = id(99); // the last rows to be inserted

    await expect(load(envelope)).rejects.toThrow();

    expect(await db.select().from(users)).toEqual([]);
  });

  // One insert statement takes 65,535 parameters, five per message.
  it('AC-583: loads more messages than one statement holds', async () => {
    const envelope = buildEnvelope();
    const [message] = envelope.project_messages;
    envelope.project_messages = Array.from({ length: 14_000 }, () => ({
      ...message!,
      id: randomUUID(),
    }));

    await load(envelope);

    expect((await stored()).project_messages).toHaveLength(14_000);
  });
});
