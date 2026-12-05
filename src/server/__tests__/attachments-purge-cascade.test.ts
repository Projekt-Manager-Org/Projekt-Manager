/**
 * API integration tests — project purge cascades attachments; for a
 * customer delete AC-540 (its archived projects' attachments go too) and
 * AC-541 (a part-way failure changes nothing).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authDelete,
  getDb,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import type { AttachmentStorageClient, StorageClient } from '../storage/client.js';
import { getEnv } from '../config/env.js';
import { TEST_OBJECT_METADATA } from '../../test/fixtures/objectEnvelope.js';
import { ProjectCrudService } from '../services/ProjectCrudService.js';
import type { ServiceLogger } from '../services/Logger.js';

const SILENT_LOGGER: ServiceLogger = { info: () => {}, error: () => {} };

async function seedCustomerId(ownerToken: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/customers');
  const customers = res.json().customers ?? res.json().data;
  if (!Array.isArray(customers) || customers.length === 0) {
    throw new Error('Seed setup: at least one customer required');
  }
  return customers[0].id;
}

/** Create a fresh project, returning its id. */
async function createProject(ownerToken: string, customerId: string): Promise<string> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const res = await authPost(ownerToken, '/api/projects', {
    number: `PC-${suffix}`,
    title: `Purge-cascade fixture ${suffix}`,
    customerId,
  });
  if (res.statusCode !== 201) {
    throw new Error(`project create failed ${res.statusCode} ${res.body}`);
  }
  return res.json().id as string;
}

/** Archive a project in preparation for purge (AC-503 precondition). */
async function archiveProject(ownerToken: string, projectId: string): Promise<void> {
  const res = await authDelete(ownerToken, `/api/projects/${projectId}`);
  if (res.statusCode !== 200) {
    throw new Error(`archive failed ${res.statusCode} ${res.body}`);
  }
}

interface SeededAttachment {
  id: string;
  originalKey: string;
  thumbKey: string | null;
}

/** Direct-insert a ready attachment (raw SQL is allowlisted under __tests__/). */
async function seedReadyAttachment(
  projectId: string,
  storage: StorageClient,
  withThumb: boolean,
): Promise<SeededAttachment> {
  const { db, pool } = createDatabase();
  const id = crypto.randomUUID();
  const originalKey = `attachments/${projectId}/${id}.orig`;
  const thumbKey = withThumb ? `attachments/${projectId}/${id}.thumb` : null;
  try {
    // ADR-0024: ready rows must carry a wrapped DEK + ciphertext size
    // (CHECK `attachments_wrapped_dek_required_when_ready`). Synthetic
    // envelope bytes are fine — the cascade test pins DB cleanup, not
    // unwrap-time decryption.
    const wrappedDek = Buffer.alloc(192, 0x55).toString('base64');
    const wrappedThumbDek = withThumb ? Buffer.alloc(192, 0x66).toString('base64') : null;
    await db.execute(sql`
      INSERT INTO attachments
        (id, project_id, status, kind, label, filename, mime_type, size_bytes,
         ciphertext_size_bytes, ciphertext_thumb_size_bytes,
         original_key, thumb_key, has_thumbnail,
         wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
      VALUES (${id}, ${projectId}, 'ready',
              ${withThumb ? 'photo' : 'binary'},
              ${withThumb ? 'foto' : 'sonstiges'},
              ${'file-' + id.slice(0, 6)},
              ${withThumb ? 'image/jpeg' : 'application/pdf'},
              1024,
              1088, ${withThumb ? 1088 : null},
              ${originalKey}, ${thumbKey}, ${withThumb},
              ${wrappedDek}, ${wrappedThumbDek}, 1)
    `);
  } finally {
    await pool.end();
  }
  await storage.upload(
    originalKey,
    Buffer.from('primary'),
    'application/octet-stream',
    TEST_OBJECT_METADATA,
  );
  if (thumbKey) {
    await storage.upload(thumbKey, Buffer.from('thumb'), 'image/webp', TEST_OBJECT_METADATA);
  }
  return { id, originalKey, thumbKey };
}

async function attachmentRowExists(id: string): Promise<boolean> {
  const { db, pool } = createDatabase();
  try {
    const r = await db.execute(sql`SELECT 1 FROM attachments WHERE id = ${id} LIMIT 1`);
    return r.rows.length > 0;
  } finally {
    await pool.end();
  }
}

async function attachmentRow(id: string): Promise<Record<string, unknown> | undefined> {
  const { db, pool } = createDatabase();
  try {
    return (await db.execute(sql`SELECT * FROM attachments WHERE id = ${id}`)).rows[0];
  } finally {
    await pool.end();
  }
}

async function objectAbsent(storage: StorageClient, key: string): Promise<boolean> {
  try {
    await storage.download(key);
    return false;
  } catch {
    return true;
  }
}

describe('Attachment purge cascade', () => {
  let ownerToken: string;
  let customerId: string;
  let storage: AttachmentStorageClient;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    customerId = await seedCustomerId(ownerToken);

    const env = getEnv();
    storage = createStorageClientFromEnv(env);
  });

  afterAll(async () => {
    await stopApp();
  });

  // -------------------------------------------------------------------
  // A customer delete purges its archived projects through the same
  // cascade (AC-540).
  // -------------------------------------------------------------------
  it("AC-540: a customer delete removes its archived projects' attachments and hides their objects", async () => {
    const created = await authPost(ownerToken, '/api/customers', {
      name: `Delete-cascade fixture ${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(created.statusCode).toBe(201);
    const ownCustomerId = created.json().id as string;
    const projectId = await createProject(ownerToken, ownCustomerId);
    const photo = await seedReadyAttachment(projectId, storage, true);
    const binary = await seedReadyAttachment(projectId, storage, false);
    await archiveProject(ownerToken, projectId);

    const del = await authDelete(ownerToken, `/api/customers/${ownCustomerId}`);
    expect(del.statusCode).toBe(204);

    expect(await attachmentRowExists(photo.id)).toBe(false);
    expect(await attachmentRowExists(binary.id)).toBe(false);
    expect(await objectAbsent(storage, photo.originalKey)).toBe(true);
    expect(await objectAbsent(storage, photo.thumbKey!)).toBe(true);
    expect(await objectAbsent(storage, binary.originalKey)).toBe(true);
  });

  // -------------------------------------------------------------------
  // A customer delete that fails part-way changes nothing (AC-541). A
  // test trigger fails the customer row's DELETE — the last domain write,
  // after both archived projects were purged in the same transaction — so
  // the rollback has the whole cascade to undo.
  // -------------------------------------------------------------------
  it('AC-541: a customer delete failing after its archived projects were purged changes nothing', async () => {
    const created = await authPost(ownerToken, '/api/customers', {
      name: `Delete-rollback fixture ${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(created.statusCode).toBe(201);
    const ownCustomerId = created.json().id as string;
    const projects = [
      await createProject(ownerToken, ownCustomerId),
      await createProject(ownerToken, ownCustomerId),
    ];
    const photo = await seedReadyAttachment(projects[0], storage, true);
    const binary = await seedReadyAttachment(projects[1], storage, false);
    for (const id of projects) await archiveProject(ownerToken, id);

    const { db, pool } = createDatabase();
    const auditCount = async () =>
      ((await db.execute(sql`SELECT COUNT(*)::int AS c FROM audit_log`)).rows[0] as { c: number })
        .c;
    try {
      const auditBefore = await auditCount();
      // DDL takes no bind parameters; the id is a uuid this test minted.
      await pool.query(`
        CREATE FUNCTION test_fail_customer_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'forced customer delete failure'; END $$;
        CREATE TRIGGER test_fail_customer_delete BEFORE DELETE ON customers
        FOR EACH ROW WHEN (OLD.id = '${ownCustomerId}')
        EXECUTE FUNCTION test_fail_customer_delete();
      `);
      let del;
      try {
        del = await authDelete(ownerToken, `/api/customers/${ownCustomerId}`);
      } finally {
        await pool.query(`
          DROP TRIGGER test_fail_customer_delete ON customers;
          DROP FUNCTION test_fail_customer_delete();
        `);
      }

      expect(del.statusCode).toBe(500);
      expect((await authGet(ownerToken, `/api/customers/${ownCustomerId}`)).statusCode).toBe(200);
      for (const id of projects) {
        const project = await authGet(ownerToken, `/api/projects/${id}`);
        expect(project.statusCode).toBe(200);
        expect(project.json().deleted).toBe(true);
      }
      expect(await attachmentRowExists(photo.id)).toBe(true);
      expect(await attachmentRowExists(binary.id)).toBe(true);
      expect(await objectAbsent(storage, photo.originalKey)).toBe(false);
      expect(await objectAbsent(storage, photo.thumbKey!)).toBe(false);
      expect(await objectAbsent(storage, binary.originalKey)).toBe(false);
      expect(await auditCount()).toBe(auditBefore);
    } finally {
      await pool.end();
    }
  });

  it('AC-428: purge removes every attachment row and hides every backing object', async () => {
    const projectId = await createProject(ownerToken, customerId);
    const photo = await seedReadyAttachment(projectId, storage, true);
    const binary = await seedReadyAttachment(projectId, storage, false);
    await archiveProject(ownerToken, projectId);

    const purgeRes = await authDelete(ownerToken, `/api/projects/${projectId}/purge`);
    expect(purgeRes.statusCode).toBe(204);

    // FK cascade on the table.
    expect(await attachmentRowExists(photo.id)).toBe(false);
    expect(await attachmentRowExists(binary.id)).toBe(false);

    // The FK cascade alone leaves the objects readable; the storage-side
    // cleanup has to run alongside the DB delete.
    expect(await objectAbsent(storage, photo.originalKey)).toBe(true);
    expect(await objectAbsent(storage, photo.thumbKey!)).toBe(true);
    expect(await objectAbsent(storage, binary.originalKey)).toBe(true);
  });

  it('AC-430: archive leaves attachment rows and backing objects unchanged', async () => {
    const projectId = await createProject(ownerToken, customerId);
    const attachment = await seedReadyAttachment(projectId, storage, true);
    const before = await attachmentRow(attachment.id);

    await archiveProject(ownerToken, projectId);

    expect(await attachmentRow(attachment.id)).toEqual(before);
    expect(await objectAbsent(storage, attachment.originalKey)).toBe(false);
    expect(await objectAbsent(storage, attachment.thumbKey!)).toBe(false);
  });

  // The route builds its own storage client, so the failure is injected at
  // the service boundary.
  it('AC-429: a failing object hide during purge still completes the purge', async () => {
    const projectId = await createProject(ownerToken, customerId);
    const photo = await seedReadyAttachment(projectId, storage, true);
    await archiveProject(ownerToken, projectId);
    const ownerRow = await getDb().execute(
      sql`SELECT id FROM users WHERE username = ${SEED_USERS.owner.username}`,
    );
    const hideAttempts: string[] = [];
    const failingStorage: AttachmentStorageClient = {
      ...storage,
      hide: async (key: string) => {
        hideAttempts.push(key);
        throw new Error('injected hide failure');
      },
    };
    const service = new ProjectCrudService(getDb(), { storage: failingStorage });

    await service.purgeProject(projectId, (ownerRow.rows[0] as { id: string }).id, SILENT_LOGGER);

    expect(hideAttempts).toEqual([photo.originalKey, photo.thumbKey]);
    expect((await authGet(ownerToken, `/api/projects/${projectId}`)).statusCode).toBe(404);
    expect(await attachmentRowExists(photo.id)).toBe(false);
  });

  // -------------------------------------------------------------------
  // Project purge removes the storage-usage view alongside
  // the project row. Cascade is a property of the data layer
  // (`project_storage_usage.project_id REFERENCES projects(id)
  // ON DELETE CASCADE` in schema.ts) — not an
  // orchestrated cleanup step.
  //
  // GET /api/storage-usage no longer counts the purged project's prior
  // totals — the global sum drops by exactly the bytes the purged
  // project carried at purge time. A usage row surviving the purge would
  // keep its totals: the trigger short-circuit (`pg_trigger_depth() > 1`
  // in the baseline migration) skips the cascaded attachment deletes.
  // -------------------------------------------------------------------
  describe('project purge removes the storage-usage view', () => {
    interface UsageTotals {
      ready: { plaintext: number; ciphertext: number };
      hidden: { plaintext: number; ciphertext: number };
    }

    async function readGlobalUsage(): Promise<UsageTotals> {
      const res = await authGet(ownerToken, '/api/storage-usage');
      if (res.statusCode !== 200) {
        throw new Error(`global usage read failed ${res.statusCode} ${res.body}`);
      }
      return res.json() as UsageTotals;
    }

    /** The project's `project_storage_usage` row, or null when absent. */
    async function readProjectUsage(projectId: string): Promise<UsageTotals | null> {
      const { db, pool } = createDatabase();
      try {
        const r = await db.execute(sql`
          SELECT space_ready_bytes, space_hidden_bytes,
                 ciphertext_ready_bytes, ciphertext_hidden_bytes
          FROM project_storage_usage
          WHERE project_id = ${projectId}
        `);
        const row = r.rows[0] as Record<string, string | number> | undefined;
        if (!row) return null;
        return {
          ready: {
            plaintext: Number(row.space_ready_bytes),
            ciphertext: Number(row.ciphertext_ready_bytes),
          },
          hidden: {
            plaintext: Number(row.space_hidden_bytes),
            ciphertext: Number(row.ciphertext_hidden_bytes),
          },
        };
      } finally {
        await pool.end();
      }
    }

    /** Direct-insert a hidden attachment so the purge covers both buckets. */
    async function seedHiddenAttachment(
      projectId: string,
      withThumb: boolean,
    ): Promise<SeededAttachment> {
      const { db, pool } = createDatabase();
      const id = crypto.randomUUID();
      const originalKey = `attachments/${projectId}/${id}.orig`;
      const thumbKey = withThumb ? `attachments/${projectId}/${id}.thumb` : null;
      try {
        // Hidden rows inherit the wrapped DEK and ciphertext sizes
        // from their `ready` predecessor — synthetic envelope is fine
        // here, the assertion is on the cascade, not on unwrap.
        const wrappedDek = Buffer.alloc(192, 0x77).toString('base64');
        const wrappedThumbDek = withThumb ? Buffer.alloc(192, 0x88).toString('base64') : null;
        await db.execute(sql`
          INSERT INTO attachments
            (id, project_id, status, kind, label, filename, mime_type, size_bytes,
             ciphertext_size_bytes, ciphertext_thumb_size_bytes,
             original_key, thumb_key, has_thumbnail, hidden_at,
             wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
          VALUES (${id}, ${projectId}, 'hidden',
                  ${withThumb ? 'photo' : 'binary'},
                  ${withThumb ? 'foto' : 'sonstiges'},
                  ${'h-' + id.slice(0, 6)},
                  ${withThumb ? 'image/jpeg' : 'application/pdf'},
                  2048,
                  2112, ${withThumb ? 320 : null},
                  ${originalKey}, ${thumbKey}, ${withThumb}, now(),
                  ${wrappedDek}, ${wrappedThumbDek}, 1)
        `);
      } finally {
        await pool.end();
      }
      return { id, originalKey, thumbKey };
    }

    it("excludes the purged project's prior totals from the global roll-up (AC-447)", async () => {
      const projectId = await createProject(ownerToken, customerId);
      await seedReadyAttachment(projectId, storage, true);
      await seedHiddenAttachment(projectId, false);

      // Snapshot per-project totals at purge time, then snapshot the
      // global sum. After purge, the global sum drops by exactly the
      // per-project totals — this is the cascade made externally
      // observable.
      const projectUsage = await readProjectUsage(projectId);
      if (!projectUsage) throw new Error('usage row missing before purge');

      const globalBefore = await readGlobalUsage();

      await archiveProject(ownerToken, projectId);
      const purgeRes = await authDelete(ownerToken, `/api/projects/${projectId}/purge`);
      expect(purgeRes.statusCode).toBe(204);

      const globalAfter = await readGlobalUsage();

      // Global drops by exactly the purged project's per-bucket totals.
      // Pinning the difference (rather than asserting an absolute
      // value) is robust to other tests' state without diluting the
      // cascade-observable assertion.
      expect(globalAfter.ready.plaintext).toBe(
        globalBefore.ready.plaintext - projectUsage.ready.plaintext,
      );
      expect(globalAfter.ready.ciphertext).toBe(
        globalBefore.ready.ciphertext - projectUsage.ready.ciphertext,
      );
      expect(globalAfter.hidden.plaintext).toBe(
        globalBefore.hidden.plaintext - projectUsage.hidden.plaintext,
      );
      expect(globalAfter.hidden.ciphertext).toBe(
        globalBefore.hidden.ciphertext - projectUsage.hidden.ciphertext,
      );
    });
  });
});
