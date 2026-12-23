/**
 * API integration tests — company profile (data-model.md §5.17) and what
 * an issuance takes from it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { seed } from '../seed.js';
import path from 'path';
import { fileURLToPath } from 'url';
import type pg from 'pg';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authPut,
  expectedVersion,
  getDb,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { BRANDING } from '../../config/brandingConfig.js';
import { createDatabase } from '../db/connection.js';
import { CompanyProfileService } from '../services/CompanyProfileService.js';
import type { AuthUser } from '../middleware/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');

interface Project {
  id: string;
  status: string;
}

const completeProfileBody = {
  companyName: 'Maler Berger GmbH',
  address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
  taxId: '111/222/33333',
  ustId: 'DE123456789',
  iban: 'DE89370400440532013000',
  accentColor: '#f60',
  footerText: 'Vielen Dank für Ihren Auftrag.',
  defaultTaxMode: 'standard' as const,
};

async function rechnungFaelligProjectId(
  ownerToken: string,
  skipIds: Set<string> = new Set(),
): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
  const rows = (res.json().data as Project[]).filter((p) => !skipIds.has(p.id));
  if (rows.length === 0) throw new Error('seed missing project in rechnung_faellig');
  return rows[0]!.id;
}

async function createDraft(ownerToken: string, projectId: string): Promise<string> {
  const res = await authPost(ownerToken, '/api/invoices', {
    projectId,
    lines: [
      {
        description: 'Anstrich',
        quantity: 1,
        unit: 'p',
        unitPrice: 1000,
        taxRate: 19,
      },
    ],
    performanceDate: '2026-04-10',
  });
  if (res.statusCode !== 201) {
    throw new Error(`createDraft failed ${res.statusCode} ${res.body}`);
  }
  return res.json().id as string;
}

describe('AC-574, AC-576: who may read and change the company profile', () => {
  beforeAll(async () => {
    await startApp();
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-574: a request without a session is refused', async () => {
    const res = await authGet('', '/api/company-profile');
    expect(res.statusCode).toBe(401);
  });

  it.each(['office', 'worker1', 'bookkeeper'] as const)(
    'AC-576: %s reads it but may not change it',
    async (user) => {
      const token = await login(SEED_USERS[user].username, SEED_DEFAULT_PASSWORD);
      expect((await authGet(token, '/api/company-profile')).statusCode).toBe(200);

      const res = await authPut(token, '/api/company-profile', {
        ...completeProfileBody,
        expectedVersion: 1,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('NOT_PERMITTED');
    },
  );
});

describe('AC-721: the database holds exactly one company profile', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    const conn = createDatabase();
    pool = conn.pool;
    await migrate(conn.db, { migrationsFolder });
    await seed(conn.db, { force: true });
  });

  afterAll(async () => {
    await pool.end();
  });

  // `singleton` is the discriminator a second row would have to get around.
  it.each([
    ['a second profile', `INSERT INTO company_profile (company_name) VALUES ('Zweite')`],
    [
      'a second profile with another discriminator',
      `INSERT INTO company_profile (company_name, singleton) VALUES ('Zweite', false)`,
    ],
    ['deleting the profile', `DELETE FROM company_profile`],
  ])('refuses %s', async (_label, statement) => {
    await expect(pool.query(statement)).rejects.toThrow();
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS c FROM company_profile`);
    expect(rows).toEqual([{ c: 1 }]);
  });
});

// ---------------------------------------------------------------------
// AC-623 — Audit row shape on PUT.
// ---------------------------------------------------------------------

describe('AC-623: a company profile save writes one audit entry', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('writes exactly one audit row with entityType=company_profile, action=update, ancestor null, before/after populated', async () => {
    // Snapshot the row pre-mutation, drive a PUT with distinct values,
    // re-read the audit row, assert shape.
    const beforeRes = await authGet(ownerToken, '/api/company-profile');
    expect(beforeRes.statusCode).toBe(200);
    const before = beforeRes.json();

    const after = {
      ...completeProfileBody,
      footerText: `Audit-test footer ${crypto.randomUUID().slice(0, 8)}`,
    };

    const { db, pool } = createDatabase();
    let auditCountBefore: number;
    try {
      const res = await db.execute(
        sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'company_profile'`,
      );
      auditCountBefore = (res.rows[0] as { c: number }).c;
    } finally {
      await pool.end();
    }

    const put = await authPut(ownerToken, '/api/company-profile', {
      ...after,
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
    });
    expect([200, 204]).toContain(put.statusCode);

    const { db: db2, pool: pool2 } = createDatabase();
    try {
      const res = await db2.execute(sql`
        SELECT entity_type, action, actor_kind, actor_id,
               ancestor_entity_type, ancestor_entity_id, payload
        FROM audit_log
        WHERE entity_type = 'company_profile'
        ORDER BY created_at DESC LIMIT 1
      `);
      const auditCountRes = await db2.execute(
        sql`SELECT COUNT(*)::int AS c FROM audit_log WHERE entity_type = 'company_profile'`,
      );
      const auditCountAfter = (auditCountRes.rows[0] as { c: number }).c;

      // Exactly one new audit row.
      expect(auditCountAfter - auditCountBefore).toBe(1);

      const row = res.rows[0] as Record<string, unknown>;
      expect(row.entity_type).toBe('company_profile');
      expect(row.action).toBe('update');
      expect(row.actor_kind).toBe('user');
      expect(row.actor_id).not.toBeNull();
      // Ancestor pair null — top-level entity, parity with customer / user.
      expect(row.ancestor_entity_type).toBeNull();
      expect(row.ancestor_entity_id).toBeNull();

      const payload = row.payload as {
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      };
      expect(payload.before).toBeDefined();
      expect(payload.after).toBeDefined();
      // Per AC-623: payload.after matches the post-write state and
      // payload.before matches the pre-write state. Pin every
      // snapshotted column the spec lists in §5.17 — companyName,
      // address, taxId, footerText — not just the one that changed.
      expect(payload.after.companyName).toBe(after.companyName);
      expect(payload.after.address).toEqual(after.address);
      expect(payload.after.taxId).toBe(after.taxId);
      expect(payload.after.footerText).toBe(after.footerText);
      expect(payload.before.companyName).toBe(before.companyName);
      expect(payload.before.address).toEqual(before.address);
      expect(payload.before.taxId).toBe(before.taxId);
      expect(payload.before.footerText).toBe(before.footerText);
    } finally {
      await pool2.end();
    }
  });
});

describe('AC-722, AC-723: saving the company profile', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    expect((await save({})).statusCode).toBe(200);
  });

  afterAll(async () => {
    await stopApp();
  });

  async function read() {
    return (await authGet(ownerToken, '/api/company-profile')).json();
  }

  async function save(override: Record<string, unknown>) {
    return authPut(ownerToken, '/api/company-profile', {
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
      ...completeProfileBody,
      ...override,
    });
  }

  it('AC-722: stores every entered value, up to each length limit', async () => {
    // data-model.md §5.17. Differs from `completeProfileBody` in every field.
    const entered = {
      companyName: 'n'.repeat(200),
      address: { street: 's'.repeat(200), zip: '1'.repeat(20), city: 'c'.repeat(200) },
      taxId: 't'.repeat(50),
      ustId: 'u'.repeat(50),
      iban: 'i'.repeat(50),
      accentColor: BRANDING.accent.light,
      footerText: 'f'.repeat(2000),
      defaultTaxMode: 'reverse_charge',
    };
    expect((await save(entered)).statusCode).toBe(200);
    expect(await read()).toMatchObject(entered);
  });

  it('AC-722: clears the optional values', async () => {
    const cleared = { iban: null, accentColor: null, footerText: null };
    expect((await save(cleared)).statusCode).toBe(200);
    expect(await read()).toMatchObject(cleared);
  });

  const { address } = completeProfileBody;
  it.each([
    ['companyName', { companyName: '' }],
    ['companyName', { companyName: 'n'.repeat(201) }],
    ['street', { address: { ...address, street: '' } }],
    ['street', { address: { ...address, street: 's'.repeat(201) } }],
    ['zip', { address: { ...address, zip: '' } }],
    ['zip', { address: { ...address, zip: '1'.repeat(21) } }],
    ['city', { address: { ...address, city: '' } }],
    ['city', { address: { ...address, city: 'c'.repeat(201) } }],
    ['taxId', { taxId: '' }],
    ['taxId', { taxId: 't'.repeat(51) }],
    ['ustId', { ustId: '' }],
    ['ustId', { ustId: 'u'.repeat(51) }],
    ['iban', { iban: 'i'.repeat(51) }],
    ['accentColor', { accentColor: '#1234' }],
    ['accentColor', { accentColor: 'orange' }],
    ['footerText', { footerText: 'f'.repeat(2001) }],
    ['defaultTaxMode', { defaultTaxMode: 'kleinunternehmer' }],
  ])('AC-723: refuses a bad %s: %j', async (field, override) => {
    const before = await read();
    const res = await save(override);
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.json().details)).toContain(field);
    expect(await read()).toEqual(before);
  });
});

describe('AC-691: an issued invoice keeps the company profile of its issuance', () => {
  let ownerToken: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    // Seed a complete profile so the issue path runs.
    await authPut(ownerToken, '/api/company-profile', {
      ...completeProfileBody,
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
    });
  });

  afterAll(async () => {
    await stopApp();
  });

  it('takes every issuer field from the profile; a later profile change leaves it alone', async () => {
    const projectId = await rechnungFaelligProjectId(ownerToken);
    const draftId = await createDraft(ownerToken, projectId);

    const issueRes = await authPost(
      ownerToken,
      `/api/invoices/${draftId}/issue`,
      await expectedVersion(ownerToken, `/api/invoices/${draftId}`),
    );
    expect(issueRes.statusCode).toBe(200);
    const invoiceId = issueRes.json().id as string;
    const { defaultTaxMode: _mode, accentColor: _color, ...issuer } = completeProfileBody;
    expect(issueRes.json().issuer).toEqual(issuer);
    const snapshotDescriptor = issueRes.json().renderedPdfBinaryDescriptorId as string;

    const mutated = await authPut(ownerToken, '/api/company-profile', {
      ...(await expectedVersion(ownerToken, '/api/company-profile')),
      companyName: 'Neu GmbH',
      address: { street: 'Neuweg 99', zip: '20095', city: 'Hamburg' },
      taxId: '999/999/99999',
      ustId: 'DE999999999',
      iban: null,
      footerText: null,
      defaultTaxMode: 'standard',
    });
    expect(mutated.statusCode).toBe(200);

    const reread = await authGet(ownerToken, `/api/invoices/${invoiceId}`);
    expect(reread.json().issuer).toEqual(issuer);
    expect(reread.json().renderedPdfBinaryDescriptorId).toBe(snapshotDescriptor);
  });
});

// The service repeats the route's owner check for callers that do not
// come through a route. Not observable from outside, hence no AC.
describe('CompanyProfileService.upsert checks the role itself', () => {
  beforeAll(async () => {
    await startApp();
  });

  afterAll(async () => {
    await stopApp();
  });

  it('refuses a caller who is not the owner', async () => {
    const service = new CompanyProfileService(getDb());
    const caller: AuthUser = {
      id: crypto.randomUUID(),
      username: 'office',
      displayName: 'Office',
      roles: ['office'],
      email: null,
      themePreference: 'system',
      pushMuted: false,
    };
    await expect(
      service.upsert(caller, 1, completeProfileBody, { info: () => {}, error: () => {} }),
    ).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
  });
});
