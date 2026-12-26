/**
 * AC-230 — the feature manifest reports the state each feature runs in.
 *
 * The manifest reads `featureStatus()`. These tests pin that each
 * feature's gate agrees with it for the same configuration: push (the
 * VAPID resolver, dev defaults included, and the dispatcher the app
 * installs) and backup (the backup runner).
 * The first-run administrator gate needs a database and is pinned in
 * bootstrap.test.ts; the email-extraction gate calls `featureStatus`
 * directly.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpush from 'web-push';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Env } from '../config/env.js';
import { featureStatus } from '../config/features.js';
import { resolveVapidKeyMaterial, withDevVapidDefaults } from '../config/vapid.js';
import { backupConfigFromEnv } from '../backup-runner.js';
import { buildApp } from '../app.js';
import type { Database } from '../db/connection.js';
import { registerNotificationPublisher } from '../services/notification-publisher.js';
import { noopPushDispatcher } from '../services/PushDispatcher.js';
import { WebPushDispatcher } from '../services/WebPushDispatcher.js';

vi.mock('../services/notification-publisher.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  registerNotificationPublisher: vi.fn(),
}));

const PUSH_KEY = webpush.generateVAPIDKeys().privateKey;
const SUBJECT = 'mailto:ops@example.test';

/** Only the fields the gates under test read; the rest stay unset. */
function makeEnv(overrides: Partial<Env>): Env {
  return { NODE_ENV: 'production', ...overrides } as Env;
}

describe('AC-230: push runs exactly when the manifest reports it enabled', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'feature-gates-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const cases: [string, Partial<Env>][] = [
    ['production, nothing set', {}],
    ['production, key only', { VAPID_PRIVATE_KEY: PUSH_KEY }],
    ['production, subject only', { VAPID_SUBJECT: SUBJECT }],
    ['production, whitespace key', { VAPID_PRIVATE_KEY: '   ', VAPID_SUBJECT: SUBJECT }],
    ['production, whitespace subject', { VAPID_PRIVATE_KEY: PUSH_KEY, VAPID_SUBJECT: '  ' }],
    ['production, both set', { VAPID_PRIVATE_KEY: PUSH_KEY, VAPID_SUBJECT: SUBJECT }],
    ['development, nothing set', { NODE_ENV: 'development' }],
    ['test, nothing set', { NODE_ENV: 'test' }],
  ];

  it.each(cases)('%s', (_label, overrides) => {
    const env = withDevVapidDefaults(makeEnv(overrides), { dataDir });
    const manifestEnabled = featureStatus(env, 'push').enabled;
    const runs = resolveVapidKeyMaterial({ env }) !== null;
    expect(runs).toBe(manifestEnabled);
  });

  it('in development without VAPID values, the manifest reports push enabled', () => {
    const env = withDevVapidDefaults(makeEnv({ NODE_ENV: 'development' }), { dataDir });
    expect(featureStatus(env, 'push')).toEqual({ enabled: true });
  });

  it.each([
    [
      'sends pushes and hands the browser its key (AC-674) when the keys resolve',
      { VAPID_PRIVATE_KEY: PUSH_KEY, VAPID_SUBJECT: SUBJECT },
    ],
    ['does neither when they do not', {}],
  ])('the app %s', async (_label, overrides) => {
    const vapid = resolveVapidKeyMaterial({ env: makeEnv(overrides) });
    // Wiring only: the one route called here does not touch the database.
    const app = buildApp({ db: {} as Database, vapid });
    try {
      const { dispatcher } = vi.mocked(registerNotificationPublisher).mock.lastCall![0];
      if (vapid) expect(dispatcher).toBeInstanceOf(WebPushDispatcher);
      else expect(dispatcher).toBe(noopPushDispatcher);
      const key = await app.inject({ method: 'GET', url: '/api/push/vapid-public-key' });
      expect(key.json()).toEqual({ vapidPublicKey: vapid?.publicKey ?? null });
    } finally {
      await app.close();
    }
  });

  it('start.ts writes the manifest from the env push resolves from', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const start = readFileSync(path.resolve(here, '../start.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    const defaults = /const\s+(\w+)\s*=\s*withDevVapidDefaults\s*\(/.exec(start);
    expect(defaults, 'start.ts applies withDevVapidDefaults').not.toBeNull();
    const featureEnv = defaults![1];
    expect(start).toMatch(new RegExp(`\\bemitFeatureManifest\\s*\\(\\s*${featureEnv}\\b`));
    expect(start).toMatch(
      new RegExp(`\\bresolveVapidKeyMaterial\\s*\\(\\s*\\{[^}]*\\benv\\s*:\\s*${featureEnv}\\b`),
    );
  });
});

describe('AC-230: the backup runner runs exactly when the manifest reports backup enabled', () => {
  const ALL: Partial<Env> = {
    BACKUP_STORAGE_ACCESS_KEY: 'ak',
    BACKUP_STORAGE_SECRET_KEY: 'sk',
    BACKUP_STORAGE_ENDPOINT: 'https://s3.example.com',
    BACKUP_STORAGE_BUCKET: 'pm-backups',
    BACKUP_STORAGE_REGION: 'eu-central-003',
    BACKUP_AGE_RECIPIENT: 'age1placeholder',
  };

  const cases: [string, Partial<Env>][] = [
    ['nothing set', {}],
    ['every value set', ALL],
    ['BACKUP_STORAGE_ENDPOINT missing', { ...ALL, BACKUP_STORAGE_ENDPOINT: undefined }],
    ['BACKUP_AGE_RECIPIENT missing', { ...ALL, BACKUP_AGE_RECIPIENT: undefined }],
    ['whitespace BACKUP_STORAGE_BUCKET', { ...ALL, BACKUP_STORAGE_BUCKET: '  ' }],
  ];

  it.each(cases)('%s', (_label, overrides) => {
    const env = makeEnv(overrides);
    const status = featureStatus(env, 'backup');
    if (status.enabled) {
      expect(() => backupConfigFromEnv(env)).not.toThrow();
    } else {
      expect(() => backupConfigFromEnv(env)).toThrow(status.reason);
    }
  });
});
