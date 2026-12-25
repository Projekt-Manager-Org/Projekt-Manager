/**
 * API integration tests — invoice drafts and the document download
 * (AC-683, AC-684, AC-686, AC-687, AC-709, AC-711). Amounts and line
 * limits, issuance, cancellation, export and permissions have their own
 * files.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPut,
  authPatch,
  authDelete,
  expectedVersion,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { parseObjectBody } from '../../domain/objectBody.js';
import { getEnv } from '../config/env.js';
import { createDatabase } from '../db/connection.js';
import { KeyEnvelopeService } from '../services/KeyEnvelopeService.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';

const year = new Date().getFullYear();

interface Project {
  id: string;
  number: string;
  status: string;
  customerId: string;
}

/** A seeded project a draft can be issued for. Issuing uses it up (AC-692). */
async function rechnungFaelligProjectId(ownerToken: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
  const rows = res.json().data as Project[];
  if (rows.length === 0) throw new Error('seed missing project in rechnung_faellig');
  return rows[0]!.id;
}

/** A seeded project no other test here needs, so it can be archived. */
async function anyActiveProjectId(ownerToken: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?limit=200');
  const p = (res.json().data as Project[]).find((r) => r.status === 'in_arbeit');
  if (!p) throw new Error('seed missing in_arbeit project');
  return p.id;
}

/** Archive a project (soft-delete) for the AC-826 404 arm. */
async function archiveProject(ownerToken: string, projectId: string): Promise<void> {
  const res = await authDelete(ownerToken, `/api/projects/${projectId}`);
  if (res.statusCode !== 200) {
    throw new Error(`archive failed ${res.statusCode} ${res.body}`);
  }
}

/** Direct-insert a draft invoice row for tests that need a starting state. */
async function seedDraftInvoice(
  projectId: string,
  recipient?: Record<string, unknown>,
): Promise<string> {
  const { db, pool } = createDatabase();
  try {
    const id = crypto.randomUUID();
    const r = recipient ?? {
      name: 'Test-Recipient',
      address: { street: 'Strasse 1', zip: '12345', city: 'Berlin' },
    };
    const lines = [
      {
        description: 'Test',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 100,
        lineTotal: 100,
        taxRate: 19,
      },
    ];
    const totals = { perRate: [], netGrandTotal: 100, taxGrandTotal: 0, grossGrandTotal: 100 };
    const issuer = {
      companyName: '',
      address: { street: '', zip: '', city: '' },
      taxId: '',
    };
    await db.execute(sql`
      INSERT INTO invoices
        (id, project_id, status, tax_mode, profile,
         issuer, recipient, lines, totals)
      VALUES (${id}, ${projectId}, 'draft', 'standard', 'zugferd-en16931',
              ${JSON.stringify(issuer)}::jsonb,
              ${JSON.stringify(r)}::jsonb,
              ${JSON.stringify(lines)}::jsonb,
              ${JSON.stringify(totals)}::jsonb)
    `);
    return id;
  } finally {
    await pool.end();
  }
}

/** Direct-insert an issued or cancelled invoice without a document. */
async function seedIssuedInvoice(
  projectId: string,
  suffix: string,
  status: 'issued' | 'cancelled' = 'issued',
): Promise<string> {
  const { db, pool } = createDatabase();
  try {
    const id = crypto.randomUUID();
    const number = `RE-${year}-${suffix.padStart(4, '0')}`;
    const issuer = {
      companyName: 'Test GmbH',
      address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
    };
    const recipient = {
      name: 'Kunde',
      address: { street: 'Kundenstr. 2', zip: '20095', city: 'Hamburg' },
    };
    const lines = [
      {
        description: 'Test',
        quantity: 1,
        unit: 'pauschal',
        unitPrice: 100,
        lineTotal: 100,
        taxRate: 19,
      },
    ];
    const totals = {
      perRate: [{ taxRate: 19, netSubtotal: 100, taxAmount: 19 }],
      netGrandTotal: 100,
      taxGrandTotal: 19,
      grossGrandTotal: 119,
    };
    await db.execute(sql`
      INSERT INTO invoices
        (id, project_id, status, number, issue_date, performance_date,
         tax_mode, profile, issuer, recipient, lines, totals,
         rendered_pdf_binary_descriptor_id)
      VALUES (${id}, ${projectId}, ${status}, ${number}, NOW(), CURRENT_DATE,
              'standard', 'zugferd-en16931',
              ${JSON.stringify(issuer)}::jsonb,
              ${JSON.stringify(recipient)}::jsonb,
              ${JSON.stringify(lines)}::jsonb,
              ${JSON.stringify(totals)}::jsonb,
              NULL)
    `);
    return id;
  } finally {
    await pool.end();
  }
}

/** The fields a successful issue needs (AC-698); the seed leaves them empty. */
async function ensureCompanyProfileComplete(
  ownerToken: string,
  defaultTaxMode: 'standard' | 'reverse_charge' = 'standard',
): Promise<void> {
  const res = await authPut(ownerToken, '/api/company-profile', {
    ...(await expectedVersion(ownerToken, '/api/company-profile')),
    companyName: 'Test Maler GmbH',
    address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    iban: 'DE89370400440532013000',
    accentColor: '#f60',
    footerText: 'Vielen Dank für Ihren Auftrag.',
    defaultTaxMode,
  });
  if (![200, 204].includes(res.statusCode)) {
    throw new Error(`ensureCompanyProfileComplete failed ${res.statusCode} ${res.body}`);
  }
}

/** Issue a new draft through the API, so that its document exists. */
async function issueViaApi(token: string, projectId: string): Promise<string> {
  const draft = await authPost(token, '/api/invoices', {
    projectId,
    recipient: { name: 'Müller-Söhne GmbH' },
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
  });
  if (draft.statusCode !== 201) {
    throw new Error(`issueViaApi — draft create failed ${draft.statusCode} ${draft.body}`);
  }
  const draftId = draft.json().id as string;
  const issued = await authPost(
    token,
    `/api/invoices/${draftId}/issue`,
    await expectedVersion(token, `/api/invoices/${draftId}`),
  );
  if (issued.statusCode !== 200) {
    throw new Error(`issueViaApi — issue failed ${issued.statusCode} ${issued.body}`);
  }
  return issued.json().id as string;
}

describe('Invoice drafts and documents', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    await ensureCompanyProfileComplete(ownerToken);
    projectId = await rechnungFaelligProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  describe('AC-683, AC-523: POST /api/invoices', () => {
    it('AC-683, AC-684: stores a draft without number or issue date, and what the user sent', async () => {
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
      });
      expect(res.statusCode).toBe(201);

      const body = res.json();
      expect(body.id).toBeDefined();
      expect(body.status).toBe('draft');
      expect(body.number).toBeNull();
      expect(body.issueDate).toBeNull();
      expect(body.renderedPdfBinaryDescriptorId ?? null).toBeNull();
      expect(body.projectId).toBe(projectId);
      expect(body.lines).toEqual([
        {
          description: 'Anstrich Fassade',
          quantity: 1,
          unit: 'pauschal',
          unitPrice: 1500,
          taxRate: 19,
          lineTotal: 1500,
        },
      ]);
      expect(body.performanceDate).toBe('2026-04-10');

      // AC-623
      const { db, pool } = createDatabase();
      try {
        const r = await db.execute(sql`
          SELECT entity_type, action, ancestor_entity_type, ancestor_entity_id
            FROM audit_log
           WHERE entity_id = ${body.id as string}
           ORDER BY created_at DESC
        `);
        expect(r.rows.length).toBe(1);
        const row = r.rows[0] as Record<string, string>;
        expect(row.entity_type).toBe('invoice');
        expect(row.action).toBe('create');
        expect(row.ancestor_entity_type).toBe('project');
        expect(row.ancestor_entity_id).toBe(projectId);
      } finally {
        await pool.end();
      }
    });

    it("AC-683: stores the user's tax mode, or the profile's default without one", async () => {
      await ensureCompanyProfileComplete(ownerToken, 'reverse_charge');
      try {
        const chosen = await authPost(ownerToken, '/api/invoices', {
          projectId,
          taxMode: 'standard',
        });
        expect(chosen.json().taxMode).toBe('standard');
        const unset = await authPost(ownerToken, '/api/invoices', { projectId });
        expect(unset.json().taxMode).toBe('reverse_charge');
      } finally {
        await ensureCompanyProfileComplete(ownerToken);
      }
    });

    it('draft on an archived project returns 404 NOT_FOUND (AC-826)', async () => {
      const archivableId = await anyActiveProjectId(ownerToken);
      await archiveProject(ownerToken, archivableId);

      const res = await authPost(ownerToken, '/api/invoices', {
        projectId: archivableId,
        lines: [],
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('NOT_FOUND');
    });

    it('taxMode outside TaxMode (kleinunternehmer) is rejected with 422 VALIDATION_ERROR (AC-686)', async () => {
      // ADR-0026 § Tax modes: only `standard` and `reverse_charge` (#552).
      const res = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
        taxMode: 'kleinunternehmer',
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.json().details)).toContain('taxMode');
    });

    it('calendar-invalid performanceDate is rejected with 422 VALIDATION_ERROR (AC-686 — no silent normalization)', async () => {
      // `new Date('2026-02-30')` would become 2026-03-02 without a word.
      for (const bad of ['2026-02-30', '2026-02-29', '2025-04-31', '2025-09-31']) {
        const res = await authPost(ownerToken, '/api/invoices', {
          projectId,
          lines: [],
          performanceDate: bad,
        });
        expect(res.statusCode, `expected ${bad} to be rejected`).toBe(422);
        expect(res.json().code).toBe('VALIDATION_ERROR');
      }
    });

    it('AC-684: stores a leap day unchanged', async () => {
      const res = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
        performanceDate: '2024-02-29',
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().performanceDate).toBe('2024-02-29');
    });

    it('explicit recipient overrides the project-customer pre-fill field-by-field', async () => {
      const res = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
        recipient: {
          name: 'Override Name GmbH',
          address: { street: 'Override 1', zip: '99999', city: 'Override-Stadt' },
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().recipient).toMatchObject({
        name: 'Override Name GmbH',
        address: { street: 'Override 1', zip: '99999', city: 'Override-Stadt' },
      });
    });

    it('fields absent from a partial recipient come from the current customer', async () => {
      const created = await authPost(ownerToken, '/api/customers', {
        name: 'Alt GmbH',
        address: { street: 'Altweg 1', zip: '10115', city: 'Berlin' },
        ustId: 'DE111111111',
      });
      expect(created.statusCode).toBe(201);
      const customer = created.json();
      const project = await authPost(ownerToken, '/api/projects', {
        number: `RCPT-${crypto.randomUUID().slice(0, 8)}`,
        title: 'Empfänger-Korrektur',
        customerId: customer.id,
      });
      expect(project.statusCode).toBe(201);

      const corrected = {
        name: 'Neu GmbH',
        address: { street: 'Neuweg 2', zip: '20095', city: 'Hamburg' },
        ustId: 'DE222222222',
      };
      const edit = await authPatch(ownerToken, `/api/customers/${customer.id}`, {
        expectedVersion: customer.version,
        ...corrected,
      });
      expect(edit.statusCode).toBe(200);

      const untouched = await authPost(ownerToken, '/api/invoices', {
        projectId: project.json().id,
        lines: [],
        recipient: {},
      });
      expect(untouched.statusCode).toBe(201);
      expect(untouched.json().recipient).toEqual(corrected);

      const overridden = await authPost(ownerToken, '/api/invoices', {
        projectId: project.json().id,
        lines: [],
        recipient: { ustId: 'DE333333333' },
      });
      expect(overridden.statusCode).toBe(201);
      expect(overridden.json().recipient).toEqual({ ...corrected, ustId: 'DE333333333' });

      // Cleared is set, not "unset": the customer's values stay out.
      const cleared = await authPost(ownerToken, '/api/invoices', {
        projectId: project.json().id,
        lines: [],
        recipient: { address: null, ustId: null },
      });
      expect(cleared.statusCode).toBe(201);
      const stored = await authGet(ownerToken, `/api/invoices/${cleared.json().id}`);
      expect(stored.json().recipient).toMatchObject({ name: corrected.name });
      expect(stored.json().recipient.address ?? null).toBeNull();
      expect(stored.json().recipient.ustId ?? null).toBeNull();
    });
  });

  describe('AC-684, AC-686, AC-687: saving and discarding a draft', () => {
    it('AC-684: stores the recipient, lines, tax mode and performance date as entered', async () => {
      const draftId = await seedDraftInvoice(projectId);
      const url = `/api/invoices/${draftId}`;
      const entered = {
        recipient: {
          name: 'Neu GmbH',
          address: { street: 'Neuweg 2', zip: '20095', city: 'Hamburg' },
          ustId: 'DE222222222',
        },
        taxMode: 'reverse_charge',
        performanceDate: '2026-03-01',
      };
      const lines = [
        { description: 'Spachteln', quantity: 2, unit: 'h', unitPrice: 45.5, taxRate: 0 },
        { description: 'Streichen', quantity: 12.5, unit: 'm²', unitPrice: 8.1234, taxRate: 7 },
      ];
      const saved = await authPatch(ownerToken, url, {
        ...(await expectedVersion(ownerToken, url)),
        ...entered,
        lines,
      });
      expect(saved.statusCode).toBe(200);
      expect((await authGet(ownerToken, url)).json()).toMatchObject({
        ...entered,
        lines: lines.map((line) => expect.objectContaining(line)),
      });
    });

    it('AC-684: clears the performance date and the address, and keeps every field not sent', async () => {
      const recipient = {
        name: 'Alt GmbH',
        address: { street: 'Altweg 1', zip: '10115', city: 'Berlin' },
        ustId: 'DE111111111',
      };
      const draftId = await seedDraftInvoice(projectId, recipient);
      const url = `/api/invoices/${draftId}`;
      const save = async (change: Record<string, unknown>): Promise<void> => {
        const res = await authPatch(ownerToken, url, {
          ...(await expectedVersion(ownerToken, url)),
          ...change,
        });
        expect(res.statusCode).toBe(200);
      };
      await save({ performanceDate: '2026-03-01' });
      const before = (await authGet(ownerToken, url)).json();

      await save({ recipient: { name: 'Neu GmbH' } });
      const renamed = (await authGet(ownerToken, url)).json();
      expect(renamed.recipient).toEqual({ ...recipient, name: 'Neu GmbH' });
      expect(renamed.performanceDate).toBe('2026-03-01');
      expect(renamed.lines).toEqual(before.lines);
      expect(renamed.taxMode).toBe(before.taxMode);

      await save({ performanceDate: null });
      expect((await authGet(ownerToken, url)).json().performanceDate).toBeNull();

      await save({ recipient: { address: null } });
      const noAddress = (await authGet(ownerToken, url)).json().recipient;
      expect(noAddress).toMatchObject({ name: 'Neu GmbH', ustId: recipient.ustId });
      expect(noAddress.address ?? null).toBeNull();
    });

    it('AC-686: PATCH with a taxMode outside TaxMode (kleinunternehmer) → 422 VALIDATION_ERROR; draft unchanged', async () => {
      const draftId = await seedDraftInvoice(projectId);
      const before = (await authGet(ownerToken, `/api/invoices/${draftId}`)).json();

      const res = await authPatch(ownerToken, `/api/invoices/${draftId}`, {
        ...(await expectedVersion(ownerToken, `/api/invoices/${draftId}`)),
        taxMode: 'kleinunternehmer',
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.json().details)).toContain('taxMode');
      const after = (await authGet(ownerToken, `/api/invoices/${draftId}`)).json();
      expect(after.taxMode).toBe(before.taxMode);
      expect(after.version).toBe(before.version);
    });

    it('AC-687, AC-623: discarding a draft removes it and writes one audit row', async () => {
      const draftId = await seedDraftInvoice(projectId);

      const { db, pool } = createDatabase();
      let auditBefore: number;
      try {
        const r = await db.execute(
          sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_id = ${draftId}`,
        );
        auditBefore = (r.rows[0] as { c: number }).c;
      } finally {
        await pool.end();
      }

      const { expectedVersion: v } = await expectedVersion(ownerToken, `/api/invoices/${draftId}`);
      const del = await authDelete(ownerToken, `/api/invoices/${draftId}?expectedVersion=${v}`);
      expect(del.statusCode).toBe(204);

      const get = await authGet(ownerToken, `/api/invoices/${draftId}`);
      expect(get.statusCode).toBe(404);

      const { db: db2, pool: pool2 } = createDatabase();
      try {
        const r = await db2.execute(sql`
          SELECT entity_type, action, ancestor_entity_type, ancestor_entity_id
            FROM audit_log
           WHERE entity_id = ${draftId}
           ORDER BY created_at DESC
        `);
        expect(r.rows.length - auditBefore).toBe(1);
        const row = r.rows[0] as Record<string, string>;
        expect(row.entity_type).toBe('invoice');
        expect(row.action).toBe('invoice:delete');
        expect(row.ancestor_entity_type).toBe('project');
        expect(row.ancestor_entity_id).toBe(projectId);
      } finally {
        await pool2.end();
      }
    });
  });

  describe('AC-709: an issued or cancelled invoice is frozen', () => {
    const attempts = {
      edit: (url: string, v: number) =>
        authPatch(ownerToken, url, { expectedVersion: v, lines: [], performanceDate: null }),
      discard: (url: string, v: number) => authDelete(ownerToken, `${url}?expectedVersion=${v}`),
      issue: (url: string, v: number) =>
        authPost(ownerToken, `${url}/issue`, { expectedVersion: v }),
    };

    it.each([
      ['issued', 'edit', '9001'],
      ['issued', 'discard', '9002'],
      ['issued', 'issue', '9003'],
      ['cancelled', 'edit', '9004'],
      ['cancelled', 'discard', '9005'],
      ['cancelled', 'issue', '9006'],
    ] as const)('refuses, on an %s invoice, to %s it', async (status, attempt, suffix) => {
      const id = await seedIssuedInvoice(projectId, suffix, status);
      const url = `/api/invoices/${id}`;
      const before = (await authGet(ownerToken, url)).json();

      const res = await attempts[attempt](url, before.version);
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('INVOICE_FROZEN');
      expect((await authGet(ownerToken, url)).json()).toEqual(before);
    });
  });

  describe('AC-686: recipient field limits', () => {
    const address = { street: 'Hauptstr. 1', zip: '50667', city: 'Köln' };
    const overLimit: Array<[string, Record<string, unknown>]> = [
      ['a name over 255 characters', { name: 'n'.repeat(256), address }],
      [
        'a street over 200 characters',
        { name: 'R', address: { ...address, street: 's'.repeat(201) } },
      ],
      ['a zip over 20 characters', { name: 'R', address: { ...address, zip: '5'.repeat(21) } }],
      ['a city over 200 characters', { name: 'R', address: { ...address, city: 'c'.repeat(201) } }],
      ['a USt-IdNr. over 50 characters', { name: 'R', address, ustId: 'D'.repeat(51) }],
    ];

    async function invoiceCount(): Promise<number> {
      const { db, pool } = createDatabase();
      try {
        const res = await db.execute(sql`SELECT COUNT(*)::int AS c FROM invoices`);
        return (res.rows[0] as { c: number }).c;
      } finally {
        await pool.end();
      }
    }

    it.each(overLimit)('POST refuses %s and creates nothing', async (_label, recipient) => {
      const before = await invoiceCount();
      const res = await authPost(ownerToken, '/api/invoices', { projectId, lines: [], recipient });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(await invoiceCount()).toBe(before);
    });

    it.each(overLimit)('PATCH refuses %s and changes nothing', async (_label, recipient) => {
      const draftId = await seedDraftInvoice(projectId);
      const url = `/api/invoices/${draftId}`;
      const before = (await authGet(ownerToken, url)).json();

      const res = await authPatch(ownerToken, url, {
        ...(await expectedVersion(ownerToken, url)),
        recipient,
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect((await authGet(ownerToken, url)).json()).toEqual(before);
    });

    it('accepts values exactly at each limit', async () => {
      const res = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
        recipient: {
          name: 'n'.repeat(255),
          address: { street: 's'.repeat(200), zip: '5'.repeat(20), city: 'c'.repeat(200) },
          ustId: 'D'.repeat(50),
        },
      });
      expect(res.statusCode).toBe(201);
    });
  });

  describe('AC-711, AC-789: GET /api/invoices/:id/pdf', () => {
    /** The stored document, decrypted here rather than by the service. */
    async function storedDocument(descriptorId: string): Promise<Buffer> {
      const { db, pool } = createDatabase();
      const envelope = new KeyEnvelopeService({
        recipient: process.env.BINARY_AGE_RECIPIENT!,
        identity: readFileSync(process.env.BINARY_AGE_IDENTITY_PATH!, 'utf-8').trim(),
      });
      try {
        const res = await db.execute(sql`
          SELECT original_key, wrapped_dek FROM attachments WHERE id = ${descriptorId}
        `);
        const row = res.rows[0] as { original_key: string; wrapped_dek: string };
        const object = await createStorageClientFromEnv(getEnv()).download(row.original_key);
        const ct = Buffer.from(parseObjectBody(object.data).ciphertext);
        const dek = Buffer.from(await envelope.unwrap(Buffer.from(row.wrapped_dek, 'base64')));
        const decipher = crypto.createDecipheriv('aes-256-gcm', dek, ct.subarray(0, 12));
        decipher.setAuthTag(ct.subarray(ct.length - 16));
        return Buffer.concat([decipher.update(ct.subarray(12, ct.length - 16)), decipher.final()]);
      } finally {
        envelope.close();
        await pool.end();
      }
    }

    it('delivers the stored document of an issued and a cancelled invoice and of a Storno, named after number and recipient', async () => {
      const issuedId = await issueViaApi(ownerToken, await rechnungFaelligProjectId(ownerToken));

      const expectDocument = async (id: string): Promise<void> => {
        const invoice = (await authGet(ownerToken, `/api/invoices/${id}`)).json();
        const res = await authGet(ownerToken, `/api/invoices/${id}/pdf`);
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['cache-control']).toBe('no-store');
        // `filename*` is percent-encoded UTF-8 (RFC 5987).
        expect(decodeURIComponent(String(res.headers['content-disposition']))).toContain(
          `${invoice.number}_Müller-Söhne-GmbH.pdf`,
        );
        const stored = await storedDocument(invoice.renderedPdfBinaryDescriptorId);
        expect(res.rawPayload.equals(stored)).toBe(true);
      };

      await expectDocument(issuedId);
      const cancel = await authPost(ownerToken, `/api/invoices/${issuedId}/cancel`, {});
      expect(cancel.statusCode).toBe(200);
      await expectDocument(issuedId);
      await expectDocument(cancel.json().storno.id as string);
    });

    it('returns 409 INVOICE_NOT_ISSUED on a draft', async () => {
      const draftId = await seedDraftInvoice(projectId);

      const res = await authGet(ownerToken, `/api/invoices/${draftId}/pdf`);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('INVOICE_NOT_ISSUED');
    });
  });
});
