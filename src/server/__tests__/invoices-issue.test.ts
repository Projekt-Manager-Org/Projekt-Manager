/**
 * API integration tests — issuing an invoice: what it writes (AC-689,
 * AC-691, AC-692), consecutive numbers (AC-694), refused issuances
 * (AC-696, AC-697, AC-698) and the encrypted document (AC-401).
 */

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPut,
  expectedVersion,
  seedProjectStatus,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase, type Database } from '../db/connection.js';
import { InvoiceRenderer, type RenderedInvoice } from '../services/InvoiceRenderer.js';
import { InvoiceIssueService } from '../services/InvoiceIssueService.js';
import { ProjectTransitionService } from '../services/ProjectTransitionService.js';
import { InvoiceBinaryService, type InvoiceBinaryDeps } from '../services/InvoiceBinaryService.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import { getEnv } from '../config/env.js';
import { getInvoiceObjectLockDays } from '../config/index.js';
import type { ServiceLogger } from '../services/Logger.js';
import { calendarDateDE, formatCalendarDateDE } from '../../domain/dateFormat.js';
import { parseObjectBody } from '../../domain/objectBody.js';

// The year of the issue date (AC-690).
const year = Number(calendarDateDE(new Date()).slice(0, 4));

/** A draft no write has touched since its create (data-model.md §6.4). */
const FRESH_DRAFT_VERSION = 1;

interface Project {
  id: string;
  number: string;
  status: string;
  customerId: string;
}

interface SseConnection {
  write(chunk: string): void;
}

interface SseBusModule {
  subscribe(c: SseConnection): void;
  unsubscribe(c: SseConnection): void;
}

async function loadBus(): Promise<SseBusModule> {
  const path = '../sse/bus.js';
  return (await import(/* @vite-ignore */ path)) as unknown as SseBusModule;
}

interface SubscribedFake extends SseConnection {
  chunks: string[];
}

function subscribeFake(bus: SseBusModule): SubscribedFake {
  const conn: SubscribedFake = {
    chunks: [],
    write(chunk: string): void {
      this.chunks.push(chunk);
    },
  };
  bus.subscribe(conn);
  return conn;
}

function countInvoiceChanged(conn: SubscribedFake): number {
  const matches = conn.chunks.join('').match(/event: invoice_changed\n/g);
  return matches ? matches.length : 0;
}

function countProjectChanged(conn: SubscribedFake): number {
  const matches = conn.chunks.join('').match(/event: project_changed\n/g);
  return matches ? matches.length : 0;
}

function countStorageUsageChanged(conn: SubscribedFake): number {
  const matches = conn.chunks.join('').match(/event: storage_usage_changed\n/g);
  return matches ? matches.length : 0;
}

/** Notification publisher observation surface — see `notification-publisher.test.ts`. */
interface DispatchObservation {
  auditEntryId: string;
  recipients: string[];
}

interface Publisher {
  onEventDispatched: (h: (entry: DispatchObservation) => void) => () => void;
}

async function loadPublisher(): Promise<Publisher> {
  const path = '../services/notification-publisher.js';
  return (await import(/* @vite-ignore */ path)) as unknown as Publisher;
}

/** Poll `predicate` for up to `ms`; events go out after the commit. */
async function waitFor(predicate: () => boolean, ms = 500): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  return predicate();
}

async function rechnungFaelligProjectId(
  ownerToken: string,
  skipIds: Set<string> = new Set(),
): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
  const rows = (res.json().data as Project[]).filter((p) => !skipIds.has(p.id));
  if (rows.length === 0) throw new Error('seed missing project in rechnung_faellig');
  return rows[0]!.id;
}

/** Run direct SQL to check the current `nextValue` on `(year, 'invoice')`. */
async function readInvoiceSequenceNextValue(): Promise<number | null> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(
      sql`SELECT next_value FROM invoice_sequence WHERE year = ${year} AND kind = 'invoice'`,
    );
    if (res.rows.length === 0) return null;
    return Number((res.rows[0] as { next_value: string | number }).next_value);
  } finally {
    await pool.end();
  }
}

async function countAuditRowsForInvoice(invoiceId: string, action?: string): Promise<number> {
  const { db, pool } = createDatabase();
  try {
    const res = action
      ? await db.execute(
          sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'invoice' AND entity_id = ${invoiceId} AND action = ${action}`,
        )
      : await db.execute(
          sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'invoice' AND entity_id = ${invoiceId}`,
        );
    return (res.rows[0] as { c: number }).c;
  } finally {
    await pool.end();
  }
}

async function createDraft(
  ownerToken: string,
  projectId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await authPost(ownerToken, '/api/invoices', {
    projectId,
    lines: [
      {
        description: 'Anstrich Fassade',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 1500,
        taxRate: 19,
      },
    ],
    performanceDate: '2026-04-10',
    ...overrides,
  });
  if (res.statusCode !== 201) {
    throw new Error(`createDraft failed ${res.statusCode} ${res.body}`);
  }
  return res.json().id as string;
}

/** The fields a successful issue needs (AC-698); the seed leaves them empty. */
async function ensureCompanyProfileComplete(ownerToken: string): Promise<void> {
  const res = await authPut(ownerToken, '/api/company-profile', {
    ...(await expectedVersion(ownerToken, '/api/company-profile')),
    companyName: 'Test Maler GmbH',
    address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    iban: 'DE89370400440532013000',
    accentColor: '#f60',
    footerText: 'Vielen Dank für Ihren Auftrag.',
    defaultTaxMode: 'standard',
  });
  expect([200, 204]).toContain(res.statusCode);
}

/** Issue a draft at the version it has now. */
async function issue(token: string, draftId: string) {
  return authPost(
    token,
    `/api/invoices/${draftId}/issue`,
    await expectedVersion(token, `/api/invoices/${draftId}`),
  );
}

describe('Invoice issuance — what it writes', () => {
  let ownerToken: string;
  let projectId: string;
  const issuedProjectIds = new Set<string>();

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-689, AC-691, AC-692, AC-693: gives the next number and the issue date, freezes the draft as it is, stores its document and moves the project', async () => {
    const draftId = await createDraft(ownerToken, projectId, {
      taxMode: 'reverse_charge',
      recipient: {
        name: 'Kunde GmbH',
        address: { street: 'Kundenstr. 2', zip: '20095', city: 'Hamburg' },
        ustId: 'DE222222222',
      },
      lines: [
        { description: 'Spachteln', quantity: 2, unit: 'h', unitPrice: 45.5, taxRate: 0 },
        { description: 'Streichen', quantity: 3, unit: 'm²', unitPrice: 8.1234, taxRate: 0 },
      ],
    });
    issuedProjectIds.add(projectId);
    const draft = (await authGet(ownerToken, `/api/invoices/${draftId}`)).json();
    const next = (await readInvoiceSequenceNextValue()) ?? 1;

    const bus = await loadBus();
    const conn = subscribeFake(bus);
    try {
      const res = await issue(ownerToken, draftId);
      expect(res.statusCode).toBe(200);

      const body = res.json();
      expect(body.status).toBe('issued');
      expect(body.number).toBe(`RE-${year}-${String(next).padStart(4, '0')}`);
      expect(body.issueDate).toBe(calendarDateDE(new Date()));
      expect(body.renderedPdfBinaryDescriptorId).toEqual(expect.any(String));
      for (const kept of [
        'recipient',
        'lines',
        'taxMode',
        'performanceDate',
        'totals',
        'profile',
      ]) {
        expect(body[kept], kept).toEqual(draft[kept]);
      }

      // The document is rendered before the row is written, from its own copy.
      const pdf = await authGet(ownerToken, `/api/invoices/${draftId}/pdf`);
      const { extractText, getDocumentProxy } = await import('unpdf');
      const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf.rawPayload)), {
        mergePages: true,
      });
      for (const printed of [
        `Rechnungsnummer: ${body.number}`,
        `Rechnungsdatum: ${formatCalendarDateDE(body.issueDate)}`,
        'Leistungsdatum: 10.04.2026',
        'Test Maler GmbH',
        'Kunde GmbH',
        'USt-IdNr.: DE222222222',
        'Spachteln',
        'Streichen',
        '115,37 €',
        '§ 13b UStG',
      ]) {
        expect(text).toContain(printed);
      }

      const proj = await authGet(ownerToken, `/api/projects/${projectId}`);
      expect(proj.json().status).toBe('abgerechnet');

      // AC-623
      const { db, pool } = createDatabase();
      try {
        const audit = await db.execute(sql`
          SELECT entity_type, ancestor_entity_type, ancestor_entity_id
          FROM audit_log
          WHERE entity_id = ${draftId} AND action = 'invoice:issue'
        `);
        expect(audit.rows).toEqual([
          {
            entity_type: 'invoice',
            ancestor_entity_type: 'project',
            ancestor_entity_id: projectId,
          },
        ]);
      } finally {
        await pool.end();
      }

      // Both events, once each. A forgotten one leaves views stale, and the
      // e2e tests of AC-833 use only a few of the operations.
      await waitFor(() => countInvoiceChanged(conn) === 1 && countProjectChanged(conn) === 1);
      expect(countInvoiceChanged(conn)).toBe(1);
      expect(countProjectChanged(conn)).toBe(1);
      // The rendered PDF raised the visible storage total.
      expect(countStorageUsageChanged(conn)).toBe(1);
    } finally {
      bus.unsubscribe(conn);
    }
  });

  it('AC-692: moves the project through the transition path: one transition:forward row, dispatched to a matching rule', async () => {
    const otherProjectId = await rechnungFaelligProjectId(ownerToken, issuedProjectIds);
    issuedProjectIds.add(otherProjectId);
    const draftId = await createDraft(ownerToken, otherProjectId);

    // A rule watching forward transitions into `abgerechnet` — the
    // notification a manual move fires (data-model.md §5.11 event
    // source mapping). Office is the only recipient source.
    const ruleRes = await authPost(ownerToken, '/api/notification-rules', {
      eventClass: 'project.transition_forward',
      stateFilter: 'abgerechnet',
      recipientSpec: { roles: ['office'], includeAssignedWorkers: false, userIds: [] },
      enabled: true,
    });
    expect(ruleRes.statusCode).toBe(201);
    const ruleId = ruleRes.json().id as string;

    const pub = await loadPublisher();
    const observations: DispatchObservation[] = [];
    const unsubscribe = pub.onEventDispatched((entry) => observations.push(entry));
    const { db, pool } = createDatabase();
    try {
      const res = await issue(ownerToken, draftId);
      expect(res.statusCode).toBe(200);

      const rows = await db.execute(sql`
        SELECT id,
               payload -> 'before' ->> 'status' AS before_status
        FROM audit_log
        WHERE entity_type = 'project' AND entity_id = ${otherProjectId}
          AND action = 'transition:forward'
          AND payload -> 'after' ->> 'status' = 'abgerechnet'
      `);
      expect(rows.rows).toHaveLength(1);
      const row = rows.rows[0] as {
        id: string;
        before_status: string;
      };
      expect(row.before_status).toBe('rechnung_faellig');

      const officeRows = await db.execute(
        sql`SELECT id FROM users WHERE username = ${SEED_USERS.office.username} LIMIT 1`,
      );
      const officeId = (officeRows.rows[0] as { id: string }).id;
      await waitFor(() => observations.some((o) => o.auditEntryId === row.id));
      const matching = observations.filter((o) => o.auditEntryId === row.id);
      expect(matching).toHaveLength(1);
      expect(matching[0]!.recipients).toContain(officeId);
    } finally {
      unsubscribe();
      await db.execute(sql`DELETE FROM notification_rule WHERE id = ${ruleId}`);
      await pool.end();
    }
  });
});

/**
 * Each racing service gets its own connection pool, so that the two
 * transactions really contend for the sequence row.
 */
describe('Invoice issuance — concurrent on two connections', () => {
  let ownerToken: string;
  let ownerId: string;
  let customerId: string;

  let connA: { db: Database; pool: import('pg').Pool };
  let connB: { db: Database; pool: import('pg').Pool };

  /** A year without a sequence row. */
  const FUTURE_YEAR = new Date().getUTCFullYear() + 5;

  async function mintRechnungFaelligProject(): Promise<string> {
    const suffix = crypto.randomUUID().slice(0, 8);
    const res = await authPost(ownerToken, '/api/projects', {
      number: `RACE-${suffix}`,
      title: `Race fixture ${suffix}`,
      customerId,
    });
    if (res.statusCode !== 201) {
      throw new Error(`mintRechnungFaelligProject failed ${res.statusCode} ${res.body}`);
    }
    const id = res.json().id as string;
    await seedProjectStatus(id, 'rechnung_faellig');
    return id;
  }

  const noopLog: ServiceLogger = {
    info: () => undefined,
    error: () => undefined,
  };

  function buildIssueServiceFor(db: Database, renderer?: InvoiceRenderer): InvoiceIssueService {
    const env = getEnv();
    const storage = createStorageClientFromEnv(env);
    const deps: InvoiceBinaryDeps = {
      storage,
      binaryAgeRecipient: env.BINARY_AGE_RECIPIENT!,
      binaryAgeIdentityPath: env.BINARY_AGE_IDENTITY_PATH!,
      invoiceObjectLockDays: getInvoiceObjectLockDays(),
    };
    const binary = new InvoiceBinaryService(db, deps);
    return new InvoiceIssueService(db, binary, renderer);
  }

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);

    const lookup = createDatabase();
    try {
      const userRows = await lookup.db.execute(
        sql`SELECT id FROM users WHERE username = ${SEED_USERS.owner.username} LIMIT 1`,
      );
      if (userRows.rows.length === 0) {
        throw new Error('seed missing owner user');
      }
      ownerId = (userRows.rows[0] as { id: string }).id;

      const customerRows = await lookup.db.execute(sql`SELECT id FROM customers LIMIT 1`);
      if (customerRows.rows.length === 0) {
        throw new Error('seed missing any customer');
      }
      customerId = (customerRows.rows[0] as { id: string }).id;
    } finally {
      await lookup.pool.end();
    }

    connA = createDatabase();
    connB = createDatabase();
  });

  afterAll(async () => {
    if (connA) await connA.pool.end();
    if (connB) await connB.pool.end();
    await stopApp();
  });

  it('AC-694: two concurrent issues take consecutive numbers', async () => {
    const projectAId = await mintRechnungFaelligProject();
    const projectBId = await mintRechnungFaelligProject();

    const draftA = await createDraft(ownerToken, projectAId);
    const draftB = await createDraft(ownerToken, projectBId);

    const serviceA = buildIssueServiceFor(connA.db);
    const serviceB = buildIssueServiceFor(connB.db);

    const before = await readInvoiceSequenceNextValue();
    const expectedFirst = before ?? 1;

    const [resultA, resultB] = await Promise.all([
      serviceA.issueDraft(draftA, FRESH_DRAFT_VERSION, ownerId, noopLog, null),
      serviceB.issueDraft(draftB, FRESH_DRAFT_VERSION, ownerId, noopLog, null),
    ]);

    const valA = Number(resultA.number!.split('-').pop());
    const valB = Number(resultB.number!.split('-').pop());
    const allocated = [valA, valB].sort((a, b) => a - b);
    expect(allocated).toEqual([expectedFirst, expectedFirst + 1]);

    const after = await readInvoiceSequenceNextValue();
    expect(after).toBe(expectedFirst + 2);
  });

  it('AC-696: a project transition committed during the render rejects the issue; the moved status stands', async () => {
    const projectId = await mintRechnungFaelligProject();
    const draftId = await createDraft(ownerToken, projectId);

    // Commits a backward move on connB while the issuance tx on connA is
    // between its project-state check and the flip.
    class ConcurrentMoveRenderer extends InvoiceRenderer {
      async render(input: Parameters<InvoiceRenderer['render']>[0]): Promise<RenderedInvoice> {
        await new ProjectTransitionService(connB.db).transitionBackward(
          projectId,
          ownerId,
          'rechnung_faellig',
          noopLog,
          null,
        );
        return super.render(input);
      }
    }

    const sequenceBefore = await readInvoiceSequenceNextValue();
    const service = buildIssueServiceFor(connA.db, new ConcurrentMoveRenderer());
    await expect(
      service.issueDraft(draftId, FRESH_DRAFT_VERSION, ownerId, noopLog, null),
    ).rejects.toMatchObject({ code: 'INVOICE_PROJECT_STATE', statusCode: 409 });

    const proj = await authGet(ownerToken, `/api/projects/${projectId}`);
    expect(proj.json().status).toBe('abnahme');
    const draft = await authGet(ownerToken, `/api/invoices/${draftId}`);
    expect(draft.json().status).toBe('draft');
    expect(await countAuditRowsForInvoice(draftId, 'invoice:issue')).toBe(0);
    expect(await readInvoiceSequenceNextValue()).toBe(sequenceBefore);
  });

  it('AC-694: two concurrent issues of a year without invoices take 1 and 2', async () => {
    const projectAId = await mintRechnungFaelligProject();
    const projectBId = await mintRechnungFaelligProject();
    const draftA = await createDraft(ownerToken, projectAId);
    const draftB = await createDraft(ownerToken, projectBId);

    const serviceA = buildIssueServiceFor(connA.db);
    const serviceB = buildIssueServiceFor(connB.db);

    const futureInstant = new Date(`${FUTURE_YEAR}-06-15T12:00:00.000Z`);
    vi.useFakeTimers({ now: futureInstant, toFake: ['Date'] });

    try {
      const rowCheck = await connA.db.execute(
        sql`SELECT next_value FROM invoice_sequence WHERE year = ${FUTURE_YEAR} AND kind = 'invoice'`,
      );
      expect(rowCheck.rows.length).toBe(0);

      const [resA, resB] = await Promise.allSettled([
        serviceA.issueDraft(draftA, FRESH_DRAFT_VERSION, ownerId, noopLog, null),
        serviceB.issueDraft(draftB, FRESH_DRAFT_VERSION, ownerId, noopLog, null),
      ]);

      expect(resA.status).toBe('fulfilled');
      expect(resB.status).toBe('fulfilled');
      if (resA.status !== 'fulfilled' || resB.status !== 'fulfilled') {
        throw new Error('unreachable — assertions above failed');
      }

      const valA = Number(resA.value.number!.split('-').pop());
      const valB = Number(resB.value.number!.split('-').pop());
      expect(new Set([valA, valB])).toEqual(new Set([1, 2]));
    } finally {
      vi.useRealTimers();
    }
  });
});

/** An issue that is refused writes nothing and tells nobody. */
async function expectRefused(
  token: string,
  draftId: string,
  statusCode: number,
  code: string,
): Promise<Record<string, unknown>> {
  const url = `/api/invoices/${draftId}`;
  const state = async () => ({
    invoice: (await authGet(token, url)).json(),
    sequence: await readInvoiceSequenceNextValue(),
    auditRows: await countAuditRowsForInvoice(draftId),
  });
  const before = await state();
  const bus = await loadBus();
  const conn = subscribeFake(bus);
  try {
    const res = await issue(token, draftId);
    expect(res.statusCode).toBe(statusCode);
    expect(res.json().code).toBe(code);
    expect(await state()).toEqual(before);
    await waitFor(() => countInvoiceChanged(conn) > 0);
    expect(countInvoiceChanged(conn)).toBe(0);
    return res.json();
  } finally {
    bus.unsubscribe(conn);
  }
}

describe('Invoice issuance — refused', () => {
  let ownerToken: string;
  let projectId: string;
  const address = { street: 'S', zip: '12345', city: 'C' };

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-696: when the project is not in Rechnung fällig', async () => {
    const list = await authGet(ownerToken, '/api/projects?limit=200');
    const target = (list.json().data as Project[]).find((p) => p.status === 'in_arbeit');
    if (!target) throw new Error('seed missing in_arbeit project');
    const draftId = await createDraft(ownerToken, target.id);
    await expectRefused(ownerToken, draftId, 409, 'INVOICE_PROJECT_STATE');
  });

  it.each([
    ['the performance date', 'performanceDate', { performanceDate: null }],
    ['a line', 'lines', { lines: [] }],
    ["the recipient's name", 'recipient.name', { recipient: { name: '', address } }],
    [
      "the recipient's street",
      'recipient.address.street',
      { recipient: { name: 'X', address: { ...address, street: '' } } },
    ],
    [
      "the recipient's zip",
      'recipient.address.zip',
      { recipient: { name: 'X', address: { ...address, zip: '' } } },
    ],
    [
      "the recipient's city",
      'recipient.address.city',
      { recipient: { name: 'X', address: { ...address, city: '' } } },
    ],
    [
      "the recipient's USt-IdNr. under reverse charge",
      'recipient.ustId',
      { taxMode: 'reverse_charge', recipient: { name: 'X', address, ustId: '' } },
    ],
  ])('AC-697: when the draft lacks %s', async (_label, path, overrides) => {
    const draftId = await createDraft(ownerToken, projectId, overrides);
    const body = await expectRefused(ownerToken, draftId, 422, 'VALIDATION_ERROR');
    // The form names the field by this path (AC-837).
    expect(body.details).toEqual({ missingFields: [path] });
  });

  it('AC-697: names every field the draft lacks at once (#1153)', async () => {
    const draftId = await createDraft(ownerToken, projectId, {
      lines: [],
      taxMode: 'reverse_charge',
      performanceDate: null,
      recipient: { name: '', address: null, ustId: null },
    });
    const body = await expectRefused(ownerToken, draftId, 422, 'VALIDATION_ERROR');
    expect(body.details).toEqual({
      missingFields: [
        'lines',
        'performanceDate',
        'recipient.name',
        'recipient.address.street',
        'recipient.address.zip',
        'recipient.address.city',
        'recipient.ustId',
      ],
    });
  });

  it('AC-698: when the company profile lacks required fields, naming them', async () => {
    const { db, pool } = createDatabase();
    try {
      // The API refuses to clear them.
      await db.execute(sql`
        UPDATE company_profile
           SET company_name = '', tax_id = '', ust_id = NULL,
               address = '{"street": "", "zip": "", "city": ""}'
      `);
    } finally {
      await pool.end();
    }
    try {
      const draftId = await createDraft(ownerToken, projectId);
      const body = await expectRefused(ownerToken, draftId, 422, 'COMPANY_PROFILE_REQUIRED');
      const { missingFields } = body.details as { missingFields: string[] };
      expect([...missingFields].sort()).toEqual([
        'address.city',
        'address.street',
        'address.zip',
        'companyName',
        'taxId',
        'ustId',
      ]);
    } finally {
      await ensureCompanyProfileComplete(ownerToken);
    }
  });
});

// ---------------------------------------------------------------------
// AC-401: storage receives an invoice document only encrypted, under its
// own key. Two issued documents are read raw from the bucket: neither is
// a PDF, and each decrypts to one only with the key wrapped on its own row.
// ---------------------------------------------------------------------
describe('Invoice issuance — the stored document is encrypted (AC-401)', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('stores each document as AES-256-GCM ciphertext under its own key', async () => {
    const first = await rechnungFaelligProjectId(ownerToken);
    const projects = [first, await rechnungFaelligProjectId(ownerToken, new Set([first]))];
    const rows: { original_key: string; wrapped_dek: string }[] = [];
    for (const projectId of projects) {
      const draftId = await createDraft(ownerToken, projectId);
      const issued = await issue(ownerToken, draftId);
      expect(issued.statusCode).toBe(200);
      const { db, pool } = createDatabase();
      try {
        const res = await db.execute(sql`
          SELECT original_key, wrapped_dek FROM attachments
          WHERE id = ${issued.json().renderedPdfBinaryDescriptorId as string}
        `);
        rows.push(res.rows[0] as { original_key: string; wrapped_dek: string });
      } finally {
        await pool.end();
      }
    }

    const storage = createStorageClientFromEnv(getEnv());
    const envelope = new KeyEnvelopeService({
      recipient: process.env.BINARY_AGE_RECIPIENT!,
      identity: readFileSync(process.env.BINARY_AGE_IDENTITY_PATH!, 'utf-8').trim(),
    });
    const deks: Buffer[] = [];
    const stored: Buffer[] = [];
    try {
      for (const row of rows) {
        // Version-2 body: strip the envelope header, keep nonce || ct || tag.
        const body = (await storage.download(row.original_key)).data;
        stored.push(Buffer.from(parseObjectBody(body).ciphertext));
        deks.push(Buffer.from(await envelope.unwrap(Buffer.from(row.wrapped_dek, 'base64'))));
      }
    } finally {
      envelope.close();
    }
    const decrypt = (ct: Buffer, dek: Buffer): Buffer => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', dek, ct.subarray(0, 12));
      decipher.setAuthTag(ct.subarray(ct.length - 16));
      return Buffer.concat([decipher.update(ct.subarray(12, ct.length - 16)), decipher.final()]);
    };

    expect(deks[0]!.equals(deks[1]!)).toBe(false);
    for (const [i, ct] of stored.entries()) {
      expect(ct.includes('%PDF-')).toBe(false);
      expect(decrypt(ct, deks[i]!).subarray(0, 5).toString('utf-8')).toBe('%PDF-');
      expect(() => decrypt(ct, deks[1 - i]!)).toThrow();
    }
  });
});
