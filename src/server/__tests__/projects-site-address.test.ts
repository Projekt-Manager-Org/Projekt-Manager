/**
 * API integration tests: project siteAddress (Baustelle).
 *
 * `siteAddress` is the Baustellen-/Leistungsadresse — distinct from
 * `customer.address` (Rechnungsadresse). `null` means the site is at the
 * customer's billing address (data-model.md §5.1); PATCH-null clears it.
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost, authPatch } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

let projectNumberCounter = 0;
function nextProjectNumber(prefix: string): string {
  projectNumberCounter++;
  // 20-char cap: "S-" + prefix (max 12) + "-" + counter (up to 4 digits).
  const capped = prefix.slice(0, 12);
  return `S-${capped}-${projectNumberCounter}`;
}

const SITE_BERLIN = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };
const SITE_BERLIN_DIVERGENT = { street: 'Schillerstr. 4', zip: '50667', city: 'Köln' };

describe('Project siteAddress (Baustelle) — POST + PATCH', () => {
  let ownerToken: string;
  let seededCustomerId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const customerRes = await authGet(ownerToken, '/api/customers');
    seededCustomerId = customerRes.json().customers[0].id;
  });

  afterAll(async () => {
    await stopApp();
  });

  const createProject = async (
    prefix: string,
    siteAddress?: typeof SITE_BERLIN | null,
  ): Promise<string> => {
    const res = await authPost(ownerToken, '/api/projects', {
      number: nextProjectNumber(prefix),
      title: `Baustelle ${prefix}`,
      customerId: seededCustomerId,
      ...(siteAddress !== undefined && { siteAddress }),
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };

  const storedSite = async (id: string): Promise<unknown> =>
    (await authGet(ownerToken, `/api/projects/${id}`)).json().siteAddress;

  describe('AC-484: the entered site address is stored', () => {
    it('on create', async () => {
      const id = await createProject('SET', SITE_BERLIN);
      expect(await storedSite(id)).toEqual(SITE_BERLIN);
    });

    it('on edit', async () => {
      const id = await createProject('PATCHSET');

      const patchRes = await authPatch(ownerToken, `/api/projects/${id}`, {
        siteAddress: SITE_BERLIN,
      });
      expect(patchRes.statusCode).toBe(200);
      expect(await storedSite(id)).toEqual(SITE_BERLIN);
    });
  });

  describe('AC-483: no site address is stored', () => {
    it.each([
      ['omitted', undefined],
      ['null', null],
    ] as const)('on create with siteAddress %s', async (label, siteAddress) => {
      const id = await createProject(`NONE-${label}`, siteAddress);
      expect(await storedSite(id)).toBeNull();
    });

    it('on edit with siteAddress null, clearing the stored one', async () => {
      const id = await createProject('PATCHNULL', SITE_BERLIN);

      const patchRes = await authPatch(ownerToken, `/api/projects/${id}`, {
        siteAddress: null,
      });
      expect(patchRes.statusCode).toBe(200);
      expect(await storedSite(id)).toBeNull();
    });
  });

  describe('AC-480: an edit of another field', () => {
    it('stores it and leaves the stored site address untouched', async () => {
      const id = await createProject('PATCHOMIT', SITE_BERLIN);

      const patchRes = await authPatch(ownerToken, `/api/projects/${id}`, {
        notes: 'Notiz ohne Adresseingriff',
      });
      expect(patchRes.statusCode).toBe(200);

      const stored = (await authGet(ownerToken, `/api/projects/${id}`)).json();
      expect(stored.notes).toBe('Notiz ohne Adresseingriff');
      expect(stored.siteAddress).toEqual(SITE_BERLIN);
    });
  });

  describe('AC-127: a retried create with a different siteAddress', () => {
    it.each([
      ['a divergent address', SITE_BERLIN_DIVERGENT],
      ['null against a stored address', null],
    ])('is refused for %s and changes nothing', async (_label, siteAddress) => {
      const id = randomUUID();
      const body = {
        id,
        number: nextProjectNumber('CONFLICT'),
        title: 'Conflict A',
        customerId: seededCustomerId,
        siteAddress: SITE_BERLIN,
      };
      expect((await authPost(ownerToken, '/api/projects', body)).statusCode).toBe(201);
      const before = (await authGet(ownerToken, `/api/projects/${id}`)).json();

      const second = await authPost(ownerToken, '/api/projects', { ...body, siteAddress });

      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('IDEMPOTENCY_CONFLICT');
      expect((await authGet(ownerToken, `/api/projects/${id}`)).json()).toEqual(before);
    });
  });

  describe('AC-485: a partial site address is refused', () => {
    const projectExists = async (number: string): Promise<boolean> => {
      const res = await authGet(
        ownerToken,
        `/api/projects?search=${encodeURIComponent(number)}&includeArchived=true`,
      );
      return (res.json().data as { number: string }[]).some((p) => p.number === number);
    };

    it.each([
      ['an empty street', { street: '', zip: '51103', city: 'Köln' }],
      ['an empty zip', { street: 'X', zip: '', city: 'Köln' }],
      ['an empty city', { street: 'Goethestr. 18', zip: '51103', city: '' }],
      ['a whitespace-only street', { street: '   ', zip: '51103', city: 'Köln' }],
    ])('on create with %s, creating nothing', async (_label, siteAddress) => {
      const number = nextProjectNumber('PART');
      const res = await authPost(ownerToken, '/api/projects', {
        number,
        title: 'Partial site',
        customerId: seededCustomerId,
        siteAddress,
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(await projectExists(number)).toBe(false);
    });

    it.each([
      ['an empty zip', null, { street: 'X', zip: '', city: 'Köln' }],
      [
        'a whitespace-only city',
        SITE_BERLIN,
        { street: 'Goethestr. 18', zip: '51103', city: ' \t' },
      ],
    ])('on edit with %s, changing nothing', async (_label, stored, siteAddress) => {
      const id = await createProject('PATCHPART', stored);

      const patchRes = await authPatch(ownerToken, `/api/projects/${id}`, { siteAddress });

      expect(patchRes.statusCode).toBe(422);
      expect(patchRes.json().code).toBe('VALIDATION_ERROR');
      expect(await storedSite(id)).toEqual(stored);
    });
  });
});
