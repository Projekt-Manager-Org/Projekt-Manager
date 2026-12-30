/**
 * Route tests: POST /api/extract — LLM email extraction (ADR-0016) — and
 * GET /api/extract/status. The upstream is a stubbed `fetch`; how well the
 * model extracts needs manual runs (src/test/fixtures/sample-emails.ts).
 * Who may call it: `access-gate.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { count } from 'drizzle-orm';
import { startApp, stopApp, getDb, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { STRINGS } from '../../config/strings.js';
import { customers, projects } from '../db/schema.js';

const KEY = 'test-key-for-integration';
const UPSTREAM = 'https://openrouter.ai/api/v1/chat/completions';

/** The service and the status route read the environment per request. */
function setExtractionKey(value: string | undefined): void {
  if (value === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = value;
}

let ownerToken: string;
let upstream: ReturnType<typeof vi.fn>;
const originalFetch = globalThis.fetch;

/** The model answers with `content`. */
const answerWith = (content: string) =>
  upstream.mockResolvedValue(Response.json({ choices: [{ message: { content } }] }));
const extract = (text: string, token = ownerToken) => authPost(token, '/api/extract', { text });

beforeAll(async () => {
  setExtractionKey(KEY);
  await startApp();
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
});

afterAll(async () => {
  await stopApp();
  setExtractionKey(undefined);
});

beforeEach(() => {
  setExtractionKey(KEY);
  upstream = vi.fn();
  globalThis.fetch = upstream as unknown as typeof fetch;
});

afterEach(() => {
  vi.unstubAllEnvs();
  globalThis.fetch = originalFetch;
});

describe('AC-102: the length of the email text', () => {
  it.each([
    ['empty text', '', KEY],
    ['blank text', ' \n\t ', KEY],
    ['more than 50,000 characters', 'x'.repeat(50_001), KEY],
    ['blank text while extraction is not configured', ' \n\t ', undefined],
    ['more than 50,000 characters while not configured', 'x'.repeat(50_001), undefined],
  ])('refuses %s as a validation error', async (_, text, key) => {
    setExtractionKey(key);

    const res = await extract(text);

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('accepts 50,000 characters', async () => {
    answerWith('{}');

    expect((await extract('x'.repeat(50_000))).statusCode).toBe(200);
  });
});

describe('AC-732: the answer carries what the model found', () => {
  const CUSTOMER = {
    name: 'Schmidt Hausverwaltung',
    phone: '0221 4711',
    email: 'info@schmidt.de',
    street: 'Kölner Str. 45',
    zip: '51429',
    city: 'Bergisch Gladbach',
  };
  const SITE = { street: 'Goethestr. 18', zip: '51103', city: 'Köln' };
  const FOUND = { customer: CUSTOMER, project: { title: 'Treppenhaus', siteAddress: SITE } };
  const NOTHING = {
    customer: { name: null, phone: null, email: null, street: null, zip: null, city: null },
    project: { title: null, siteAddress: null },
  };
  const withSite = (siteAddress: unknown) => ({ project: { title: 'X', siteAddress } });
  const long = (n: number) => 'x'.repeat(n);

  it.each<[string, string, object]>([
    ['every value', JSON.stringify(FOUND), FOUND],
    ['an answer in a json code block', '```json\n' + JSON.stringify(FOUND) + '\n```', FOUND],
    ['an answer in a plain code block', '```\n' + JSON.stringify(FOUND) + '\n```', FOUND],
    ['an answer with text around it', `Gerne:\n${JSON.stringify(FOUND)}\nViele Grüße`, FOUND],
    ['nothing for missing sections', '{}', NOTHING],
    ['nothing for empty sections', '{"customer":null,"project":null}', NOTHING],
    ['nothing for missing fields', '{"customer":{},"project":{}}', NOTHING],
    [
      'only the fields that hold text',
      JSON.stringify({ customer: { name: 'Test', phone: 4711 }, project: { title: ['X'] } }),
      { ...NOTHING, customer: { ...NOTHING.customer, name: 'Test' } },
    ],
    [
      'the found parts of a Baustelle',
      JSON.stringify(withSite({ ...SITE, zip: null })),
      withSite({ ...SITE, zip: null }),
    ],
    [
      'a blank part of a Baustelle as missing',
      JSON.stringify(withSite({ ...SITE, city: ' ' })),
      withSite({ ...SITE, city: null }),
    ],
    [
      'no Baustelle when none of its parts was found',
      JSON.stringify(withSite({ street: null, zip: '', city: null })),
      withSite(null),
    ],
    // Longer values would be refused at save (data-model.md §5.1, §5.6).
    [
      'values cut to what a save accepts',
      JSON.stringify({
        customer: Object.fromEntries(Object.keys(CUSTOMER).map((key) => [key, long(600)])),
        project: {
          title: long(600),
          siteAddress: { street: long(600), zip: long(600), city: long(600) },
        },
      }),
      {
        customer: {
          name: long(255),
          phone: long(100),
          email: long(255),
          street: long(200),
          zip: long(20),
          city: long(200),
        },
        project: {
          title: long(500),
          siteAddress: { street: long(200), zip: long(20), city: long(200) },
        },
      },
    ],
  ])('%s', async (_, content, expected) => {
    answerWith(content);

    const res = await extract('Bitte das Treppenhaus streichen.');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject(expected);
  });
});

it('AC-737: sends the whole email text and a fixed prompt, whoever asks and whatever is stored', async () => {
  vi.stubEnv('OPENROUTER_MODEL', 'test/model');
  answerWith('{}');
  const text = `Anfang ${'x'.repeat(49_988)} Ende`;
  expect(text).toHaveLength(50_000);
  const officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);

  await extract(text);
  await authPost(ownerToken, '/api/customers', { name: 'Gespeicherte Kundin' });
  answerWith('{}');
  await extract(text, officeToken);

  const [first, second] = upstream.mock.calls as [string, RequestInit][];
  expect(first![0]).toBe(UPSTREAM);
  expect(first![1]).toMatchObject({
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}` },
  });
  const { model, messages } = JSON.parse(String(first![1].body)) as {
    model: string;
    messages: { role: string; content: string }[];
  };
  expect(model).toBe('test/model');
  expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
  expect(messages[1]!.content).toBe(text);
  expect(second![1].body).toBe(first![1].body);
});

it('AC-923: allows only providers that neither retain the email text nor train on it', async () => {
  answerWith('{}');

  await extract('Bitte streichen.');

  const [, init] = upstream.mock.calls[0] as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toMatchObject({
    provider: { zdr: true, data_collection: 'deny' },
  });
});

describe('AC-733: a failing service or an unusable answer', () => {
  const answers: [string, () => Promise<Response>][] = [
    ['the service cannot be reached', () => Promise.reject(new TypeError(`${UPSTREAM} failed`))],
    ['the service reports an error', async () => new Response('openrouter down', { status: 503 })],
    // AC-782: the key must not travel on.
    [
      'the service names the key (AC-782)',
      async () => Response.json({ error: `Invalid key ${KEY}` }, { status: 401 }),
    ],
    ['the answer is no JSON', async () => new Response('<html>openrouter</html>')],
    ['the answer holds no choice', async () => Response.json({ choices: [] })],
    [
      'the model answers in prose',
      async () => Response.json({ choices: [{ message: { content: 'Das weiß ich nicht.' } }] }),
    ],
  ];

  it.each(answers)('%s: a server error that names nothing', async (_, answer) => {
    upstream.mockImplementation(answer);

    const res = await extract('Bitte streichen.');

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ code: 'SERVER_ERROR', message: STRINGS.errors.serverError });
  });
});

it('AC-738: while extraction is not configured, a server error that names no configuration', async () => {
  setExtractionKey(undefined);

  const res = await extract('Bitte streichen.');

  expect(res.statusCode).toBe(500);
  expect(res.json()).toEqual({ code: 'SERVER_ERROR', message: STRINGS.errors.serverError });
  expect(upstream).not.toHaveBeenCalled();
});

it('AC-739: a successful extraction stores no customer and no project', async () => {
  const rows = async () => {
    const [c] = await getDb().select({ n: count() }).from(customers);
    const [p] = await getDb().select({ n: count() }).from(projects);
    return [c!.n, p!.n];
  };
  answerWith('{"customer":{"name":"Erika Muster"},"project":{"title":"Bad sanieren"}}');
  const before = await rows();

  expect((await extract('Erika Muster: bitte das Bad sanieren.')).statusCode).toBe(200);

  expect(await rows()).toEqual(before);
});

describe('AC-852: the client learns whether to offer the email intake', () => {
  it.each([
    [KEY, true],
    [undefined, false],
  ])('GET /api/extract/status with key %s', async (key, configured) => {
    setExtractionKey(key);

    const res = await authGet(ownerToken, '/api/extract/status');

    expect(res.statusCode).toBe(200);
    // AC-782: nothing but the flag, so not the key either.
    expect(res.json()).toEqual({ configured });
  });
});
