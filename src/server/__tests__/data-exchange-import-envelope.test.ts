/**
 * Integration tests: `ImportService`, the business-data half of an import
 * (verification.md §15.14) — which envelopes it refuses and what a restore
 * leaves behind. Export side: `data-exchange-export-envelope.test.ts`; the
 * archive around the envelope: `data-exchange-import-archive.test.ts`.
 *
 * Every test starts from a deployment that already holds `buildEnvelope()`
 * plus one user and one attachment of its own.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import type pg from 'pg';

import { startApp, stopApp } from '../../test/api-helpers.js';
import { exportEnvelope, importEnvelope } from '../../test/data-exchange-helpers.js';
import { EXPECTED_RESTORE_PHRASE } from '../../test/seedAssumptions.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';
import { createDatabase, type Database } from '../db/connection.js';
import { attachments, auditLog, dataExchangeJob, notificationRule, users } from '../db/schema.js';
import { seed } from '../seed.js';
import { allocateInvoiceNumber } from '../repositories/invoice-read.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import {
  SCHEMA_VERSION,
  type Envelope,
  type ImportOptions,
  type MissingUserRefsPayload,
  type ValidationIssue,
} from '../../domain/dataExchange.js';
import type { AppError } from '../errors.js';

/** The import job always replaces (AC-591, AC-592 are its route's checks). */
const REPLACE: ImportOptions = { override: true, confirmationPhrase: EXPECTED_RESTORE_PHRASE };

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const OWNER = id(1);
const WORKER = id(2);
const CUSTOMER = id(11);
const PROJECT = id(21);
const ORIGINAL = id(31);
const STORNO = id(32);
/** A user of the target the envelope does not hold. */
const TARGET_ONLY_USER = id(3);
const TARGET_ONLY_USERNAME = 'nur-im-ziel';
const TARGET_ATTACHMENT = id(41);

/**
 * Fills every field in at least one row and leaves every nullable one empty in
 * another, so a value the restore loses or invents shows.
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

  return {
    schema_version: SCHEMA_VERSION,
    exported_at: '2026-01-31T00:00:00.000Z',
    users: [
      {
        id: OWNER,
        username: 'imp-owner',
        displayName: 'Import Owner',
        passwordHash: '$2b$10$DummyHashForFixture000000000000000000000000000000aa',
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
        passwordHash: '$2b$10$DummyHashForFixture000000000000000000000000000000bb',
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
        ...amounts(-25),
        id: STORNO,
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
      { year: 2026, kind: 'invoice', nextValue: 2, updatedAt: '2026-01-15T00:00:00.000Z' },
      { year: 2026, kind: 'storno', nextValue: 2, updatedAt: '2026-01-20T00:00:00.000Z' },
    ],
    attachments: [],
  };
}

const DRAFT = {
  id: id(33),
  status: 'draft' as const,
  number: null,
  issueDate: null,
  renderedPdfBinaryDescriptorId: null,
};

type Mutate = (env: Envelope) => void;

describe('ImportService', () => {
  let db: Database;
  let pool: pg.Pool;

  beforeAll(async () => {
    await startApp();
    ({ db, pool } = createDatabase());
  });

  afterAll(async () => {
    if (pool) await pool.end();
    await stopApp();
  });

  beforeEach(async () => {
    // TRUNCATE passes the immutability of issued invoices.
    await db.execute(sql`TRUNCATE invoices, invoice_sequence`);
    await importEnvelope(buildEnvelope(), REPLACE);
    await db.insert(users).values({
      id: TARGET_ONLY_USER,
      username: TARGET_ONLY_USERNAME,
      displayName: 'Nur im Ziel',
      passwordHash: 'x',
      roles: ['office'],
    });
    await insertAttachment(PROJECT);
  });

  const attachmentKey = `attachments/${PROJECT}/${TARGET_ATTACHMENT}.orig`;

  async function insertAttachment(projectId: string): Promise<void> {
    await db.insert(attachments).values({
      id: TARGET_ATTACHMENT,
      projectId,
      status: 'ready',
      kind: 'binary',
      label: 'sonstiges',
      filename: 'alt.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 100,
      ciphertextSizeBytes: 164,
      originalKey: attachmentKey,
      wrappedDek: Buffer.alloc(192, 0x33).toString('base64'),
      wrappedDekVersion: 2,
    });
  }

  async function deployment(): Promise<Omit<Envelope, 'exported_at'>> {
    const { exported_at: _exportedAt, ...data } = await exportEnvelope();
    return data;
  }

  /** Import `buildEnvelope()` as changed by `mutate`; it must fail and change nothing. */
  async function expectRefused(mutate: Mutate): Promise<AppError> {
    const before = await deployment();
    const envelope = buildEnvelope();
    mutate(envelope);

    const error = await importEnvelope(envelope, REPLACE).then(
      () => {
        throw new Error('the import was accepted');
      },
      (err: AppError) => err,
    );

    expect(await deployment()).toEqual(before);
    return error;
  }

  const refusedPaths = (error: AppError): string[] => {
    expect(error.code).toBe('VALIDATION_ERROR');
    return (error.details as ValidationIssue[]).map((issue) => issue.path);
  };

  it.each([SCHEMA_VERSION - 1, SCHEMA_VERSION + 1])(
    'AC-593: refuses schema version %i',
    async (version) => {
      const error = await expectRefused((env) => (env.schema_version = version));
      expect(error.code).toBe('SCHEMA_VERSION_MISMATCH');
    },
  );

  it('AC-593: refuses version 4, which had no messages', async () => {
    const error = await expectRefused((env) => {
      env.schema_version = 4;
      delete (env as Partial<Envelope>).project_messages;
    });
    expect(error.code).toBe('SCHEMA_VERSION_MISMATCH');
  });

  it.each<[string, Mutate, string]>([
    [
      'two customers with one id',
      (env) => env.customers.push({ ...env.customers[0]!, name: 'Doppelt' }),
      'customers[2].id',
    ],
    [
      'two projects with one id',
      (env) => env.projects.push({ ...env.projects[0]!, number: '2026-IMP-3' }),
      'projects[2].id',
    ],
    [
      'two projects with one number',
      (env) => env.projects.push({ ...env.projects[0]!, id: id(23) }),
      'projects[2].number',
    ],
    [
      'one worker assigned twice to a project',
      (env) => env.project_workers.push({ ...env.project_workers[0]! }),
      'project_workers[1]',
    ],
    [
      'two messages with one id',
      (env) => env.project_messages.push({ ...env.project_messages[0]! }),
      'project_messages[2].id',
    ],
    [
      'a message of a missing project',
      (env) => (env.project_messages[0]!.projectId = id(99)),
      'project_messages[0].projectId',
    ],
    ['an empty message', (env) => (env.project_messages[0]!.text = ''), 'project_messages[0].text'],
    [
      'a blank message',
      (env) => (env.project_messages[0]!.text = ' \n\u00a0'),
      'project_messages[0].text',
    ],
    [
      'a message of 2,001 characters',
      (env) => (env.project_messages[0]!.text = 'a'.repeat(2001)),
      'project_messages[0].text',
    ],
    [
      'a message without a text',
      (env) => Object.assign(env.project_messages[0]!, { text: null }),
      'project_messages[0].text',
    ],
    ['no company profile', (env) => (env.company_profile = []), 'company_profile'],
    [
      'a project of a missing customer',
      (env) => (env.projects[0]!.customerId = id(99)),
      'projects[0].customerId',
    ],
    [
      'a worker of a missing project',
      (env) => (env.project_workers[0]!.projectId = id(99)),
      'project_workers[0].projectId',
    ],
    [
      'an invoice of a missing project',
      (env) => (env.invoices[0]!.projectId = id(99)),
      'invoices[0].projectId',
    ],
    [
      'a Storno of a missing invoice',
      (env) => (env.invoices[1]!.cancellationOf = id(99)),
      'invoices[1].cancellationOf',
    ],
    [
      'a Storno of a Storno',
      (env) =>
        env.invoices.push({
          ...env.invoices[1]!,
          id: id(33),
          number: 'ST-2026-0002',
          cancellationOf: STORNO,
        }),
      'invoices[2].cancellationOf',
    ],
  ])('AC-593: refuses %s', async (_label, mutate, path) => {
    expect(refusedPaths(await expectRefused(mutate))).toEqual([path]);
  });

  // The user exists in the target, which the import is about to replace.
  it.each<[string, Mutate]>([
    ['customers[0].createdBy', (env) => (env.customers[0]!.createdBy = TARGET_ONLY_USER)],
    ['customers[0].updatedBy', (env) => (env.customers[0]!.updatedBy = TARGET_ONLY_USER)],
    ['projects[0].createdBy', (env) => (env.projects[0]!.createdBy = TARGET_ONLY_USER)],
    ['projects[0].updatedBy', (env) => (env.projects[0]!.updatedBy = TARGET_ONLY_USER)],
    ['project_workers[0].userId', (env) => (env.project_workers[0]!.userId = TARGET_ONLY_USER)],
    [
      'project_messages[0].createdBy',
      (env) => (env.project_messages[0]!.createdBy = TARGET_ONLY_USER),
    ],
    ['invoices[0].createdBy', (env) => (env.invoices[0]!.createdBy = TARGET_ONLY_USER)],
    ['invoices[0].updatedBy', (env) => (env.invoices[0]!.updatedBy = TARGET_ONLY_USER)],
    [
      'company_profile[0].updatedBy',
      (env) => (env.company_profile[0]!.updatedBy = TARGET_ONLY_USER),
    ],
  ])('AC-593: refuses %s naming a user the archive lacks', async (path, mutate) => {
    const error = await expectRefused(mutate);
    expect(error.code).toBe('MISSING_USER_REFS');
    expect((error.details as MissingUserRefsPayload).references).toEqual([
      { path, userId: TARGET_ONLY_USER },
    ]);
  });

  it.each<[string, Mutate, string]>([
    [
      'unitPrice: null',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { unitPrice: null }),
      'invoices[0].lines[0].unitPrice',
    ],
    [
      'taxRate: null',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { taxRate: null }),
      'invoices[0].lines[0].taxRate',
    ],
    [
      'taxRate: 42',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { taxRate: 42 }),
      'invoices[0].lines[0].taxRate',
    ],
    [
      'taxRate: 0 under standard (EN 16931 BR-S-05)',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { taxRate: 0 }),
      'invoices[0].lines[0].taxRate',
    ],
    [
      'quantity: -10',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { quantity: -10, lineTotal: -250 }),
      'invoices[0].lines[0].quantity',
    ],
    [
      'unitPrice: 1.00001',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { unitPrice: 1.00001, lineTotal: 10 }),
      'invoices[0].lines[0].unitPrice',
    ],
    [
      'lineTotal: 1 for 10 × 100',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { unitPrice: 100, lineTotal: 1 }),
      'invoices[0].lines[0].lineTotal',
    ],
    [
      'lines: null',
      ({ invoices: [inv] }) => Object.assign(inv!, { lines: null }),
      'invoices[0].lines',
    ],
    [
      'totals.grossGrandTotal: null',
      ({ invoices: [inv] }) => Object.assign(inv!.totals, { grossGrandTotal: null }),
      'invoices[0].totals',
    ],
    [
      'totals.grossGrandTotal off by 0.01',
      ({ invoices: [inv] }) => Object.assign(inv!.totals, { grossGrandTotal: 297.51 }),
      'invoices[0].totals',
    ],
    [
      'totals.perRate[0].taxAmount off by 0.01',
      ({ invoices: [inv] }) => Object.assign(inv!.totals.perRate[0]!, { taxAmount: 47.51 }),
      'invoices[0].totals',
    ],
    [
      'issued, totals consistent but derived from other lines',
      ({ invoices: [inv] }) => {
        Object.assign(inv!, { status: 'issued' });
        Object.assign(inv!.lines[0]!, { quantity: 11, lineTotal: 275 });
      },
      'invoices[0].totals',
    ],
    [
      'standard totals under taxMode reverse_charge',
      ({ invoices: [inv] }) => Object.assign(inv!, { taxMode: 'reverse_charge' }),
      'invoices[0].totals',
    ],
    [
      'taxMode outside TaxMode (kleinunternehmer, removed in #552)',
      ({ invoices: [inv] }) => Object.assign(inv!, { taxMode: 'kleinunternehmer' }),
      'invoices[0].taxMode',
    ],
    [
      'an empty line description',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { description: '' }),
      'invoices[0].lines[0].description',
    ],
    [
      'a line description over 1000 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { description: 'd'.repeat(1001) }),
      'invoices[0].lines[0].description',
    ],
    [
      'a line unit over 100 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.lines[0]!, { unit: 'u'.repeat(101) }),
      'invoices[0].lines[0].unit',
    ],
    [
      'a recipient name over 255 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.recipient, { name: 'n'.repeat(256) }),
      'invoices[0].recipient.name',
    ],
    [
      'a recipient street over 200 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.recipient.address!, { street: 's'.repeat(201) }),
      'invoices[0].recipient.address.street',
    ],
    [
      'a recipient zip over 20 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.recipient.address!, { zip: '5'.repeat(21) }),
      'invoices[0].recipient.address.zip',
    ],
    [
      'a recipient city over 200 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.recipient.address!, { city: 'c'.repeat(201) }),
      'invoices[0].recipient.address.city',
    ],
    [
      'a recipient USt-IdNr. over 50 characters',
      ({ invoices: [inv] }) => Object.assign(inv!.recipient, { ustId: 'D'.repeat(51) }),
      'invoices[0].recipient.ustId',
    ],
    [
      'a cancellation reason over 2000 characters',
      ({ invoices: [inv] }) => Object.assign(inv!, { cancellationReason: 'r'.repeat(2001) }),
      'invoices[0].cancellationReason',
    ],
  ])('AC-593: refuses an invoice with %s', async (_label, mutate, path) => {
    expect(refusedPaths(await expectRefused(mutate))).toEqual([path]);
  });

  // The database refuses these, inside the transaction that has already wiped.
  it.each<[string, Mutate]>([
    ['a cancelled invoice without an issue date', (env) => (env.invoices[0]!.issueDate = null)],
    ['an issued Storno without an issue date', (env) => (env.invoices[1]!.issueDate = null)],
    [
      'a draft with an issue date',
      (env) => env.invoices.push({ ...env.invoices[0]!, ...DRAFT, issueDate: '2026-01-15' }),
    ],
  ])('AC-593, #561: refuses %s', async (_label, mutate) => {
    expect(await expectRefused(mutate)).toMatchObject({
      cause: { constraint: 'invoices_issue_date_required_when_not_draft' },
    });
  });

  it.each([
    ['empty', { street: 'Goethestr. 18', zip: '', city: 'Köln' }],
    ['blank', { street: 'Goethestr. 18', zip: '  ', city: 'Köln' }],
  ])('AC-521: refuses a customer address with an %s zip', async (_label, address) => {
    const error = await expectRefused((env) => (env.customers[0]!.address = address));
    expect(refusedPaths(error)).toEqual(['customers[0].address']);
  });

  it('AC-485: refuses a site address with an empty zip', async () => {
    const error = await expectRefused(
      (env) => (env.projects[0]!.siteAddress = { street: 'Goethestr. 18', zip: '', city: 'Köln' }),
    );
    expect(refusedPaths(error)).toEqual(['projects[0].siteAddress']);
  });

  it.each<[string, Mutate]>([
    ['removes an issued and a cancelled invoice', (env) => (env.invoices = [])],
    ['removes the issued Storno', (env) => env.invoices.pop()],
    ['changes the number of an invoice', (env) => (env.invoices[0]!.number = 'RE-2026-0009')],
    [
      'puts another document under the number of an invoice',
      (env) => {
        env.invoices[0]!.id = id(39);
        env.invoices[1]!.cancellationOf = id(39);
      },
    ],
  ])('AC-367: refuses an archive that %s', async (_label, mutate) => {
    expect((await expectRefused(mutate)).code).toBe('IMPORT_DROPS_ISSUED_INVOICES');
  });

  it('AC-367: an archive without a draft of the deployment is accepted', async () => {
    const withDraft = buildEnvelope();
    withDraft.invoices.push({ ...withDraft.invoices[0]!, ...DRAFT });
    await importEnvelope(withDraft, REPLACE);
    expect((await deployment()).invoices).toHaveLength(3);

    await importEnvelope(buildEnvelope(), REPLACE);

    expect((await deployment()).invoices.map((i) => i.id)).toEqual([ORIGINAL, STORNO]);
  });

  describe('into another deployment: the seed, with an attachment of its own', () => {
    beforeEach(async () => {
      await seed(db, { force: true });
      await db.execute(sql`TRUNCATE invoices, invoice_sequence`);
      await insertAttachment((await deployment()).projects[0]!.id);
    });

    it('AC-594: leaves exactly the business data of the archive, whatever order its invoices have', async () => {
      const envelope = buildEnvelope();
      envelope.invoices.push({ ...envelope.invoices[0]!, ...DRAFT });
      envelope.invoices.reverse(); // the Storno before its original

      await importEnvelope(envelope, REPLACE);

      const { exported_at: _exportedAt, ...archived } = envelope;
      const restored = await deployment();
      const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
      expect({ ...restored, invoices: [...restored.invoices].sort(byId) }).toEqual({
        ...archived,
        invoices: [...archived.invoices].sort(byId),
      });
      expect(await db.select().from(attachments)).toEqual([]);
    });
  });

  it('#1511, AC-642: activity entries, notification rules and import jobs keep the users the archive holds and lose the one it lacks', async () => {
    const authors = [OWNER, WORKER, TARGET_ONLY_USER];
    await db.insert(auditLog).values(
      authors.map((actorId) => ({
        actorId,
        actorKind: 'user',
        entityType: 'customer',
        entityId: CUSTOMER,
        action: 'update',
        payload: {},
      })),
    );
    await db.insert(notificationRule).values(
      authors.map((author) => ({
        eventClass: '#1511',
        recipientSpec: { roles: [], includeAssignedWorkers: false, userIds: [] },
        createdBy: author,
        updatedBy: author,
      })),
    );
    await db
      .insert(dataExchangeJob)
      .values(authors.map((createdBy) => ({ kind: 'import', status: 'ready', createdBy })));
    const links = async () => {
      const { rows } = await db.execute(sql`
        SELECT 'entry' AS link, actor_id AS "user" FROM audit_log WHERE entity_id = ${CUSTOMER}
        UNION ALL SELECT 'rule created', created_by FROM notification_rule WHERE event_class = '#1511'
        UNION ALL SELECT 'rule updated', updated_by FROM notification_rule WHERE event_class = '#1511'
        UNION ALL SELECT 'job', created_by FROM data_exchange_job
        ORDER BY link, "user" NULLS LAST`);
      return rows;
    };
    const of = (users: (string | null)[]) =>
      ['entry', 'job', 'rule created', 'rule updated'].flatMap((link) =>
        users.map((user) => ({ link, user })),
      );
    expect(await links()).toEqual(of([OWNER, WORKER, TARGET_ONLY_USER]));

    await importEnvelope(buildEnvelope(), REPLACE);

    expect(await links()).toEqual(of([OWNER, WORKER, null]));
  });

  it.each<[string, Mutate]>([
    [
      'when two of them swapped every value, their usernames included',
      (env) => {
        const [owner, worker] = env.users;
        env.users = [
          { ...worker!, id: OWNER },
          { ...owner!, id: WORKER },
        ];
      },
    ],
    [
      'when one takes the username of a user the archive lacks',
      (env) => (env.users[0]!.username = TARGET_ONLY_USERNAME),
    ],
  ])('#1511, AC-594: users who stay get the values of the archive %s', async (_label, mutate) => {
    const envelope = buildEnvelope();
    mutate(envelope);

    await importEnvelope(envelope, REPLACE);

    expect((await deployment()).users).toEqual(envelope.users);
  });

  // Limits count characters, as the write routes do: an emoji is one, though
  // two UTF-16 units.
  it('AC-594: restores invoice texts at their length limits', async () => {
    const envelope = buildEnvelope();
    Object.assign(envelope.invoices[0]!.lines[0]!, {
      description: '🎨'.repeat(1000),
      unit: '😀'.repeat(100),
    });
    envelope.invoices[0]!.recipient = {
      name: '😀'.repeat(255),
      address: { street: '😀'.repeat(200), zip: '😀'.repeat(20), city: '😀'.repeat(200) },
      ustId: '😀'.repeat(50),
    };
    envelope.invoices[1]!.cancellationReason = '😀'.repeat(2000);

    await importEnvelope(envelope, REPLACE);

    expect((await deployment()).invoices).toEqual(envelope.invoices);
  });

  it('AC-594: restores a message of 2,000 characters', async () => {
    const envelope = buildEnvelope();
    envelope.project_messages[0]!.text = '🎨'.repeat(2000);

    await importEnvelope(envelope, REPLACE);

    expect((await deployment()).project_messages).toEqual(envelope.project_messages);
  });

  // One insert statement takes 65,535 parameters, five per message.
  it('AC-594: restores more messages than one statement holds', async () => {
    const envelope = buildEnvelope();
    const [message] = envelope.project_messages;
    envelope.project_messages = Array.from({ length: 14_000 }, () => ({
      ...message!,
      id: randomUUID(),
    }));

    await importEnvelope(envelope, REPLACE);

    expect((await deployment()).project_messages).toHaveLength(14_000);
  });

  it('AC-369: the next number is the higher of both, and a key the archive lacks keeps its own', async () => {
    await db.execute(sql`
      UPDATE invoice_sequence SET next_value = 50 WHERE year = 2026 AND kind = 'invoice'`);
    await db.execute(sql`
      INSERT INTO invoice_sequence (year, kind, next_value) VALUES (2025, 'invoice', 5)`);
    const envelope = buildEnvelope();
    envelope.invoice_sequence[0]!.nextValue = 45; // the deployment's 50 is higher
    envelope.invoice_sequence[1]!.nextValue = 9; // the deployment's 2 is lower

    await importEnvelope(envelope, REPLACE);

    const next = (year: number, kind: 'invoice' | 'storno') =>
      db.transaction(async (tx) => (await allocateInvoiceNumber(tx, year, kind)).number);
    expect(await next(2026, 'invoice')).toBe('RE-2026-0050');
    expect(await next(2026, 'storno')).toBe('ST-2026-0009');
    expect(await next(2025, 'invoice')).toBe('RE-2025-0005');
  });

  // No reaper finds the object of a row the wipe removed.
  it('#163: hides the objects of replaced attachments, and only once the import went through', async () => {
    const storage = createStorageClientFromEnv(getEnv());
    await storage.upload(
      attachmentKey,
      Buffer.from('alt'),
      'application/octet-stream',
      TEST_OBJECT_ENVELOPE,
    );

    await expectRefused((env) => (env.invoices[0]!.issueDate = null));
    await expect(storage.download(attachmentKey)).resolves.toBeDefined();

    await importEnvelope(buildEnvelope(), REPLACE);
    await expect(storage.download(attachmentKey)).rejects.toThrow();
  });
});
