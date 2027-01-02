/**
 * An object storage that accepts connections and never answers (#1607): what
 * invoices (AC-965) and everybody else (AC-966) get meanwhile, and that the
 * limit ends only a transfer that stands still.
 *
 * The limits run shortened; their production values are checked at the end.
 */

import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  authGet,
  authPost,
  authPut,
  expectedVersion,
  login,
  projectIdsInStatus,
  getDb,
  startApp,
  stopApp,
} from '../../test/api-helpers.js';
import { expectSoundInvoices } from '../../test/invoiceRules.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { getEnv } from '../config/env.js';
import { createS3Client } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';

const { REQUEST_LIMIT_MS, TURN_WAIT_MS } = vi.hoisted(() => ({
  REQUEST_LIMIT_MS: 1_000,
  TURN_WAIT_MS: 3_500,
}));
/** As many as the SDK makes. */
const REQUESTS = 3;
/** Shorter than any attempt, so none has given a connection back by then. */
const OTHERS_LIMIT_MS = 2_500;
/** More than the connections of the app's pool, node-postgres' default of 10. */
const ATTEMPTS = 12;

vi.mock('../config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/index.js')>();
  return {
    ...actual,
    STORAGE_CONFIG: {
      ...actual.STORAGE_CONFIG,
      requestTimeoutMs: REQUEST_LIMIT_MS,
      invoiceTurnWaitMs: TURN_WAIT_MS,
    },
  };
});

const urlOf = (server: Server | HttpServer): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** The real storage behind a proxy that can stop passing anything on. */
class StorageProxy {
  private silent = false;
  private sockets: Socket[] = [];
  private onSwallowed = () => {};
  private readonly server: Server;

  constructor(storage: URL) {
    this.server = createServer((client) => {
      const upstream = connect(Number(storage.port), storage.hostname);
      this.sockets.push(client, upstream);
      client.on('data', (chunk) => {
        if (this.silent) this.onSwallowed();
        else upstream.write(chunk);
      });
      upstream.pipe(client);
      client.on('error', () => {}).on('close', () => upstream.destroy());
      upstream.on('error', () => {}).on('close', () => client.destroy());
    });
  }

  async start(): Promise<string> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return urlOf(this.server);
  }

  /** Resolves once a request gets no answer. */
  fallSilent(): Promise<void> {
    this.silent = true;
    return new Promise((resolve) => (this.onSwallowed = resolve));
  }

  /** Answers new connections again, and ends the old ones. */
  recover(): void {
    this.silent = false;
    for (const socket of this.sockets.splice(0)) socket.destroy();
  }

  stop(): void {
    this.server.close();
    this.recover();
  }
}

describe('AC-965, AC-966: object storage that does not answer, while invoices are issued', () => {
  const storageEndpoint = process.env.STORAGE_ENDPOINT!;
  let proxy: StorageProxy;
  let token: string;
  let projectId: string;

  beforeAll(async () => {
    proxy = new StorageProxy(new URL(storageEndpoint));
    process.env.STORAGE_ENDPOINT = await proxy.start();
    await startApp();
    token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const profile = await authPut(token, '/api/company-profile', {
      ...(await expectedVersion(token, '/api/company-profile')),
      companyName: 'Test Maler GmbH',
      address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
      taxId: '111/222/33333',
      ustId: 'DE123456789',
      iban: 'DE89370400440532013000',
      accentColor: '#f60',
      footerText: 'Vielen Dank für Ihren Auftrag.',
      defaultTaxMode: 'standard',
    });
    expect(profile.statusCode).toBe(200);
    [projectId] = await projectIdsInStatus(token, 'in_arbeit');
  });

  afterAll(async () => {
    await expectSoundInvoices(getDb());
    await stopApp();
    proxy.stop();
    process.env.STORAGE_ENDPOINT = storageEndpoint;
  });

  afterEach(() => proxy.recover());

  async function newDraft(): Promise<string> {
    const res = await authPost(token, '/api/invoices', {
      projectId,
      type: 'abschlag',
      lines: [
        { description: 'Anstrich', quantity: 1, unit: 'pauschal', unitPrice: 100, taxRate: 19 },
      ],
      performanceDate: '2026-04-10',
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }

  const issue = (id: string) =>
    authPost(token, `/api/invoices/${id}/issue`, { expectedVersion: 1 });
  const cancel = (id: string) => authPost(token, `/api/invoices/${id}/cancel`, {});

  async function newIssued(): Promise<string> {
    const id = await newDraft();
    expect((await issue(id)).statusCode).toBe(200);
    return id;
  }

  const counter = (number: string): number => Number(number.split('-').at(-1));

  it.each([
    {
      name: 'issuing',
      prepare: newDraft,
      attempt: issue,
      unchanged: 'draft',
      numberOf: (body: { number: string }) => body.number,
    },
    {
      name: 'cancelling',
      prepare: newIssued,
      attempt: cancel,
      unchanged: 'issued',
      numberOf: (body: { storno: { number: string } }) => body.storno.number,
    },
  ])(
    '$name: others are served, every attempt fails in time and uses no number',
    async ({ prepare, attempt, unchanged, numberOf }) => {
      const before = await attempt(await prepare());
      expect(before.statusCode, before.body).toBe(200);
      const invoices: string[] = [];
      for (let i = 0; i < ATTEMPTS; i += 1) invoices.push(await prepare());

      const stuck = proxy.fallSilent();
      const start = performance.now();
      const attempts = invoices.map(async (id) => {
        const { statusCode } = await attempt(id);
        return { statusCode, ms: performance.now() - start };
      });
      await stuck;
      const projects = await Promise.race([
        authGet(token, '/api/projects'),
        sleep(OTHERS_LIMIT_MS, { statusCode: 'no answer' }),
      ]);
      expect(projects.statusCode).toBe(200);

      for (const { statusCode, ms } of await Promise.all(attempts)) {
        expect(statusCode).toBe(500);
        expect(ms).toBeLessThan(TURN_WAIT_MS + (REQUESTS + 1) * REQUEST_LIMIT_MS);
      }

      proxy.recover();
      for (const id of invoices) {
        expect((await authGet(token, `/api/invoices/${id}`)).json().status).toBe(unchanged);
      }
      const after = await attempt(invoices[0]);
      expect(after.statusCode, after.body).toBe(200);
      expect(counter(numberOf(after.json()))).toBe(counter(numberOf(before.json())) + 1);
    },
    30_000,
  );
});

describe('#1607: a download longer than the limit', () => {
  const PART = Buffer.alloc(1_000, 1);
  const PARTS = 5;
  let server: HttpServer;

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  /** Sends one part every 0.4 s, `sent` of them, and announces all. */
  async function download(sent: number): Promise<{ data: Buffer | Uint8Array }> {
    server = createHttpServer(async (_request, response) => {
      response.writeHead(200, { 'Content-Length': PARTS * PART.length });
      for (let i = 0; i < sent; i += 1) {
        response.write(PART);
        await sleep(REQUEST_LIMIT_MS * 0.4);
      }
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    return createStorageClientFromEnv({ ...getEnv(), STORAGE_ENDPOINT: urlOf(server) }).download(
      'file',
    );
  }

  it('arrives whole while it moves', async () => {
    expect((await download(PARTS)).data).toHaveLength(PARTS * PART.length);
  });

  it('fails once it stands still', async () => {
    await expect(download(1)).rejects.toThrow();
  });
});

describe('AC-965: the production limits', () => {
  const client = createS3Client({ endpoint: 'http://localhost', accessKey: 'a', secretKey: 'b' });

  it('add up to less than 60 seconds', async () => {
    const { STORAGE_CONFIG } =
      await vi.importActual<typeof import('../config/index.js')>('../config/index.js');
    const requests = await client.config.maxAttempts();

    const worst = STORAGE_CONFIG.invoiceTurnWaitMs + requests * STORAGE_CONFIG.requestTimeoutMs;
    // The rest is for rendering and the pauses between requests.
    expect(worst).toBeLessThanOrEqual(50_000);
  });

  it('end a request instead of only logging a warning', async () => {
    // Not public API, see `backup-bounds.test.ts`.
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{ requestTimeout?: number; throwOnRequestTimeout?: boolean }>;
    };
    const { requestTimeout, throwOnRequestTimeout } = await handler.configProvider;

    expect(requestTimeout).toBe(REQUEST_LIMIT_MS);
    // Without it `socketTimeout` still ends a silent request, but 3 s later each
    // time: too close to the 60 s, and no test above would notice.
    expect(throwOnRequestTimeout).toBe(true);
  });
});
