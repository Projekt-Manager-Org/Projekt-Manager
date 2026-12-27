/**
 * Invoice draft pre-fill (AC-523): `POST /api/invoices` without a
 * `recipient.ustId` takes it from the project's customer; an explicit value
 * overrides it. A project response carries the values the draft form
 * pre-fills and the customer edit form saves back.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPatch,
  expectedVersion,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

interface Project {
  id: string;
  status: string;
}

async function rechnungFaelligProjectId(ownerToken: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
  const rows = res.json().data as Project[];
  if (rows.length === 0) throw new Error('seed missing project in rechnung_faellig');
  return rows[0]!.id;
}

describe('Invoice draft: values from the customer', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
  });

  describe("A project's nested customer", () => {
    // Data prerequisite: the draft form pre-fills from it, and the edit form
    // opened from the project page saves it back, so a missing field would
    // be wiped on save.
    it('carries ustId and notes', async () => {
      const customer = await authPost(ownerToken, '/api/customers', {
        name: `UstId-Nested ${crypto.randomUUID().slice(0, 6)}`,
        ustId: 'DE123123123',
        notes: 'Kontakt über Empfehlung',
      });
      const project = await authPost(ownerToken, '/api/projects', {
        number: `UN-${crypto.randomUUID().slice(0, 8)}`,
        title: 'Nested customer fixture',
        customerId: customer.json().id,
      });
      expect(project.statusCode).toBe(201);

      const res = await authGet(ownerToken, `/api/projects/${project.json().id}`);

      expect(res.json().customer.ustId).toBe('DE123123123');
      expect(res.json().customer.notes).toBe('Kontakt über Empfehlung');
    });
  });

  describe('AC-523: Invoice draft pre-fills recipient.ustId from the project customer', () => {
    it('POST /api/invoices on a project whose customer carries ustId pre-fills Invoice.recipient.ustId', async () => {
      const projectId = await rechnungFaelligProjectId(ownerToken);

      // Resolve the customer for this project, set its ustId.
      const projRes = await authGet(ownerToken, `/api/projects/${projectId}`);
      expect(projRes.statusCode).toBe(200);
      const customerId = projRes.json().customerId as string;

      const customerUstId = `DE${crypto.randomInt(100_000_000, 999_999_999)}`;
      const patchCust = await authPatch(ownerToken, `/api/customers/${customerId}`, {
        ...(await expectedVersion(ownerToken, `/api/customers/${customerId}`)),
        ustId: customerUstId,
      });
      expect(patchCust.statusCode).toBe(200);

      // POST a draft WITHOUT explicit recipient.ustId — must auto-fill.
      const draftRes = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [{ description: 'T', quantity: 1, unit: 'p', unitPrice: 1, taxRate: 19 }],
        performanceDate: '2026-04-10',
      });
      expect(draftRes.statusCode).toBe(201);
      expect(draftRes.json().recipient.ustId).toBe(customerUstId);
    });

    it('explicit recipient.ustId in the body overrides the customer value', async () => {
      const projectId = await rechnungFaelligProjectId(ownerToken);
      const projRes = await authGet(ownerToken, `/api/projects/${projectId}`);
      const customerId = projRes.json().customerId as string;

      const customerUstId = `DE${crypto.randomInt(100_000_000, 999_999_999)}`;
      await authPatch(ownerToken, `/api/customers/${customerId}`, {
        ...(await expectedVersion(ownerToken, `/api/customers/${customerId}`)),
        ustId: customerUstId,
      });

      const overrideUstId = `DE${crypto.randomInt(100_000_000, 999_999_999)}`;
      const draftRes = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
        recipient: {
          name: 'Override',
          address: { street: 'S', zip: '12345', city: 'C' },
          ustId: overrideUstId,
        },
      });
      expect(draftRes.statusCode).toBe(201);
      // Per AC-523: an explicit `recipient` overrides
      // field-by-field. Override must win.
      expect(draftRes.json().recipient.ustId).toBe(overrideUstId);
    });

    it('customer ustId=null leaves Invoice.recipient.ustId null on the draft', async () => {
      const projectId = await rechnungFaelligProjectId(ownerToken);
      const projRes = await authGet(ownerToken, `/api/projects/${projectId}`);
      const customerId = projRes.json().customerId as string;

      const clear = await authPatch(ownerToken, `/api/customers/${customerId}`, {
        ...(await expectedVersion(ownerToken, `/api/customers/${customerId}`)),
        ustId: null,
      });
      expect(clear.statusCode).toBe(200);

      const draftRes = await authPost(ownerToken, '/api/invoices', {
        projectId,
        lines: [],
      });
      expect(draftRes.statusCode).toBe(201);
      // Customer carries no ustId → recipient.ustId is null /
      // undefined on the draft.
      const ustId = draftRes.json().recipient.ustId;
      expect(ustId === null || ustId === undefined).toBe(true);
    });
  });
});
