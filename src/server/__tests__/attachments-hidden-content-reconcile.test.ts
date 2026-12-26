/**
 * Boot-time reconciliation of attachments whose stored content is hidden
 * (AC-802, AC-803; issue #1306).
 *
 * A database restore rolls rows back to the dump; the bucket does not. An
 * attachment hidden after the dump comes back `ready` while its object's
 * current version is a delete marker. At start, before serving, the system
 * moves such an attachment to the Papierkorb, hidden since its content was
 * hidden — so the Papierkorb window (AC-426) ends when the lifecycle reaps
 * the bytes.
 *
 * Fixtures: objects are written with raw S3 calls under this fork's
 * `STORAGE_KEY_PREFIX`, so the delete markers are real; rows are seeded
 * with raw SQL to reproduce the restored state the service surface cannot
 * produce.
 *
 * Contract surface, resolved lazily so a missing module fails per test:
 *   reconcileHiddenContent({ db, storage: StorageConfig, logger })
 *     → Promise<{ movedCount: number }>
 * from `../services/attachment-hidden-content-reconcile.js`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import { createDatabase, type Database } from '../db/connection.js';
import { seed } from '../seed.js';
import { validateEnvRuntime, getEnv } from '../config/env.js';
import { storageConfigFromEnv } from '../storage/fromEnv.js';
import type { StorageConfig } from '../storage/client.js';
import type { ServiceLogger } from '../services/Logger.js';
import { withAuditLogRemoval } from '../db/auditLogRemoval.js';
import { formatErrorChain } from '../format-error-chain.js';

interface ReconcileDeps {
  db: Database;
  storage: StorageConfig;
  logger: ServiceLogger;
}

async function reconcileHiddenContent(deps: ReconcileDeps): Promise<{ movedCount: number }> {
  const mod = (await import('../services/attachment-hidden-content-reconcile.js')) as {
    reconcileHiddenContent: (deps: ReconcileDeps) => Promise<{ movedCount: number }>;
  };
  return mod.reconcileHiddenContent(deps);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../db/migrations');
const SILENT_LOGGER: ServiceLogger = { info: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Listing timestamps are millisecond-precise; consecutive writes can share one. */
const TICK_MS = 20;

describe('Boot-time reconciliation of hidden attachment content', () => {
  let db: Database;
  let pool: pg.Pool;
  let projectId: string;
  let storage: StorageConfig;
  let s3: S3Client;
  let prefix: string;

  beforeAll(async () => {
    validateEnvRuntime();
    const conn = createDatabase();
    db = conn.db;
    pool = conn.pool;
    await migrate(db, { migrationsFolder });
    await seed(db, { force: true });
    const r = await db.execute(sql`SELECT id FROM projects LIMIT 1`);
    projectId = (r.rows[0] as { id: string }).id;

    storage = storageConfigFromEnv(getEnv());
    prefix = storage.keyPrefix ?? '';
    s3 = new S3Client({
      endpoint: storage.endpoint,
      region: storage.region ?? 'us-east-1',
      credentials: { accessKeyId: storage.accessKey, secretAccessKey: storage.secretKey },
      forcePathStyle: true,
    });
  });

  afterAll(async () => {
    s3.destroy();
    await pool.end();
  });

  beforeEach(async () => {
    await withAuditLogRemoval(db, (tx) => tx.execute(sql`DELETE FROM audit_log`));
    await db.execute(sql`DELETE FROM attachments`);
  });

  async function putObject(key: string): Promise<string> {
    const { VersionId } = await s3.send(
      new PutObjectCommand({
        Bucket: storage.bucket,
        Key: prefix + key,
        Body: crypto.randomBytes(32),
        ContentType: 'application/octet-stream',
      }),
    );
    return VersionId!;
  }

  async function hideObject(key: string): Promise<void> {
    await s3.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: prefix + key }));
  }

  /** The un-hide primitive: a copy of an older version becomes current. */
  async function copyVersion(key: string, versionId: string): Promise<string> {
    const source = `${storage.bucket}/${prefix}${key}?versionId=${encodeURIComponent(versionId)}`;
    const { VersionId } = await s3.send(
      new CopyObjectCommand({ Bucket: storage.bucket, Key: prefix + key, CopySource: source }),
    );
    return VersionId!;
  }

  /** Delete-marker times of `key`, oldest first. */
  async function markerTimes(key: string): Promise<number[]> {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: storage.bucket, Prefix: prefix + key }),
    );
    return (page.DeleteMarkers ?? [])
      .filter((m) => m.Key === prefix + key)
      .map((m) => m.LastModified!.getTime())
      .sort((a, b) => a - b);
  }

  function newKey(namespace: 'attachments' | 'invoices'): { id: string; key: string } {
    const id = crypto.randomUUID();
    return { id, key: `${namespace}/${projectId}/${id}.orig` };
  }

  async function seedRow(
    id: string,
    key: string,
    status: 'ready' | 'hidden' | 'pending',
    versionId: string | null,
  ): Promise<void> {
    const complete = status !== 'pending';
    const wrappedDek = complete ? Buffer.alloc(192, 0x77).toString('base64') : null;
    await db.execute(sql`
      INSERT INTO attachments
        (id, project_id, status, kind, label, filename, mime_type, size_bytes,
         ciphertext_size_bytes, original_key, thumb_key, has_thumbnail, version_id,
         hidden_at, wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
      VALUES (${id}, ${projectId}, ${status}, 'binary', 'sonstiges',
              ${'reconcile-' + id.slice(0, 6) + '.pdf'}, 'application/pdf', 32,
              ${complete ? 48 : null}, ${key}, NULL, FALSE, ${versionId},
              ${status === 'hidden' ? sql`now() - interval '1 hour'` : null},
              ${wrappedDek}, NULL, 1)
    `);
  }

  async function rowState(id: string): Promise<{ status: string; hiddenAt: Date | null }> {
    const res = await db.execute(sql`SELECT status, hidden_at FROM attachments WHERE id = ${id}`);
    const row = res.rows[0] as { status: string; hidden_at: Date | string | null };
    return { status: row.status, hiddenAt: row.hidden_at ? new Date(row.hidden_at) : null };
  }

  it('AC-802: moves it to the Papierkorb, hidden since its own content was hidden, not since a later hide', async () => {
    // The row's version went noncurrent at the first marker; the lifecycle
    // reaps it from there, whatever happened to the key afterwards.
    const { id, key } = newKey('attachments');
    const versionId = await putObject(key);
    await sleep(TICK_MS);
    await hideObject(key);
    await sleep(TICK_MS);
    await copyVersion(key, versionId);
    await sleep(TICK_MS);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    const [firstHide, secondHide] = await markerTimes(key);
    expect(secondHide).toBeGreaterThan(firstHide);
    const state = await rowState(id);
    expect(state.status).toBe('hidden');
    expect(state.hiddenAt?.getTime()).toBe(firstHide);
  });

  it("AC-802: counts neither a hide from before its own version nor another key's", async () => {
    // Hidden, restored and hidden again: the row's version is the restored one.
    const { id, key } = newKey('attachments');
    const firstVersion = await putObject(key);
    await hideObject(key);
    await sleep(TICK_MS);
    const versionId = await copyVersion(key, firstVersion);
    await sleep(TICK_MS);
    // A key that starts with this one, hidden earlier.
    await putObject(`${key}-copy`);
    await hideObject(`${key}-copy`);
    await sleep(TICK_MS);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    const [firstHide, secondHide] = await markerTimes(key);
    const [otherHide] = await markerTimes(`${key}-copy`);
    expect(firstHide).toBeLessThan(otherHide);
    expect(otherHide).toBeLessThan(secondHide);
    expect((await rowState(id)).hiddenAt?.getTime()).toBe(secondHide);
  });

  it('AC-802: moves every one of several', async () => {
    const hidden = [newKey('attachments'), newKey('attachments')];
    for (const { id, key } of hidden) {
      const versionId = await putObject(key);
      await hideObject(key);
      await seedRow(id, key, 'ready', versionId);
    }

    const { movedCount } = await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    expect(movedCount).toBe(2);
    for (const { id } of hidden) expect((await rowState(id)).status).toBe('hidden');
  });

  it('AC-802: hidden since a newer version superseded its own, when that came before the hide', async () => {
    // A newer version makes the row's version noncurrent too; the lifecycle
    // counts from there.
    const { id, key } = newKey('attachments');
    const versionId = await putObject(key);
    await sleep(TICK_MS);
    await putObject(key);
    await sleep(TICK_MS);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: storage.bucket, Prefix: prefix + key }),
    );
    const newer = (page.Versions ?? []).find(
      (v) => v.Key === prefix + key && v.VersionId !== versionId,
    );
    const [hide] = await markerTimes(key);
    expect(newer!.LastModified!.getTime()).toBeLessThan(hide);
    expect((await rowState(id)).hiddenAt?.getTime()).toBe(newer!.LastModified!.getTime());
  });

  it('AC-802: leaves alone what is not a complete, non-hidden attachment with hidden, restorable content', async () => {
    const live = newKey('attachments');
    const liveVersion = await putObject(live.key);
    await seedRow(live.id, live.key, 'ready', liveVersion);

    // Hidden, but the row's own version is gone (reaped); another version
    // and a marker remain: nothing to restore, so it stays per AC-436.
    const ownVersionGone = newKey('attachments');
    await putObject(ownVersionGone.key);
    await hideObject(ownVersionGone.key);
    expect(await markerTimes(ownVersionGone.key)).toHaveLength(1);
    await seedRow(ownVersionGone.id, ownVersionGone.key, 'ready', 'v-reaped');

    const inTrash = newKey('attachments');
    const trashVersion = await putObject(inTrash.key);
    await hideObject(inTrash.key);
    await seedRow(inTrash.id, inTrash.key, 'hidden', trashVersion);
    const trashBefore = await rowState(inTrash.id);

    const pending = newKey('attachments');
    await putObject(pending.key);
    await hideObject(pending.key);
    await seedRow(pending.id, pending.key, 'pending', null);

    const { movedCount } = await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    expect(movedCount).toBe(0);
    expect((await rowState(live.id)).status).toBe('ready');
    expect((await rowState(ownVersionGone.id)).status).toBe('ready');
    expect(await rowState(inTrash.id)).toEqual(trashBefore);
    expect((await rowState(pending.id)).status).toBe('pending');
  });

  it('AC-364: never moves an invoice document to the Papierkorb', async () => {
    const { id, key } = newKey('invoices');
    const versionId = await putObject(key);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    expect((await rowState(id)).status).toBe('ready');
  });

  it('AC-623, AC-624: records exactly one system hide entry per moved attachment, linked to the project', async () => {
    const { id, key } = newKey('attachments');
    const versionId = await putObject(key);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await reconcileHiddenContent({ db, storage, logger: SILENT_LOGGER });

    const res = await db.execute(sql`
      SELECT action, actor_kind, ancestor_entity_type, ancestor_entity_id
      FROM audit_log WHERE entity_id = ${id}
    `);
    expect(res.rows).toEqual([
      {
        action: 'attachment:hide',
        actor_kind: 'system',
        ancestor_entity_type: 'project',
        ancestor_entity_id: projectId,
      },
    ]);
  });

  it('AC-803: fails when storage cannot be checked, changing nothing', async () => {
    const { id, key } = newKey('attachments');
    const versionId = await putObject(key);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    const err: unknown = await reconcileHiddenContent({
      db,
      storage: { ...storage, secretKey: 'not-the-secret' },
      logger: SILENT_LOGGER,
    }).catch((e: unknown) => e);
    // The chain is what start()'s fatal handler logs.
    expect(formatErrorChain(err)).toMatch(/signature/i);
    expect((await rowState(id)).status).toBe('ready');
  });

  it('AC-803: fails when an attachment cannot be moved', async () => {
    const { id, key } = newKey('attachments');
    const versionId = await putObject(key);
    await hideObject(key);
    await seedRow(id, key, 'ready', versionId);

    await db.execute(sql`
      CREATE OR REPLACE FUNCTION reconcile_test_refuse() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected move failure'; END $$ LANGUAGE plpgsql
    `);
    await db.execute(sql`
      CREATE TRIGGER reconcile_test_refuse BEFORE UPDATE ON attachments
      FOR EACH ROW EXECUTE FUNCTION reconcile_test_refuse()
    `);
    try {
      const err: unknown = await reconcileHiddenContent({
        db,
        storage,
        logger: SILENT_LOGGER,
      }).catch((e: unknown) => e);
      expect(formatErrorChain(err)).toMatch(/injected move failure/);
    } finally {
      await db.execute(sql`DROP TRIGGER reconcile_test_refuse ON attachments`);
      await db.execute(sql`DROP FUNCTION reconcile_test_refuse()`);
    }
  });
});

// AC-802 "before serving", AC-803 "refuses to start": start.ts self-invokes
// on import, so the wiring is pinned at the source level — awaited (a
// rejection reaches start()'s fatal handler) and before the server listens.
describe('AC-802, AC-803: start.ts reconciles before it listens', () => {
  const start = readFileSync(path.resolve(__dirname, '../start.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  it('awaits reconcileHiddenContent before app.listen', () => {
    const reconcile = start.search(/await\s+reconcileHiddenContent\s*\(/);
    const listen = start.search(/await\s+app\.listen\s*\(/);
    expect(reconcile, 'start.ts awaits reconcileHiddenContent').toBeGreaterThanOrEqual(0);
    expect(listen).toBeGreaterThan(reconcile);
  });
});
