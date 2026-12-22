/**
 * The two server-side guards of the version-2 upload (ADR-0024 § Init
 * flow, § Complete() flow rework), against the storage emulator:
 *
 * - AC-798: `sign` issues a PUT only for the caller's own pending upload,
 *   once, at least a minute before the orphan-reaper TTL — otherwise it
 *   could overwrite an existing object or store one after its row is gone.
 * - AC-796: `complete` refuses an object whose body header is not the
 *   one built from its row — the browser builds the body, and recovery
 *   reads the envelope from it (AC-439).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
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
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  initAttachment,
  objectBody,
  signAndPut,
  signAttachment,
  stageObjects,
  uploadAttachment,
  type SignedUpload,
} from '../../test/fixtures/attachmentUpload.js';
import { attachments, projectWorkers, users } from '../db/schema.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';
import { getEnv } from '../config/env.js';

const year = new Date().getFullYear();

async function seededProjectIds(token: string): Promise<{ id: string; number: string }[]> {
  const res = await authGet(token, '/api/projects?limit=200');
  return res.json().data as { id: string; number: string }[];
}

async function seededProjectId(token: string): Promise<string> {
  const p = (await seededProjectIds(token)).find((row) => row.number === `${year}-007`);
  if (!p) throw new Error(`seed missing ${year}-007`);
  return p.id;
}

async function statusOf(attachmentId: string): Promise<string | undefined> {
  const [row] = await getDb()
    .select({ status: attachments.status })
    .from(attachments)
    .where(eq(attachments.id, attachmentId));
  return row?.status;
}

describe('version-2 upload guards', () => {
  let ownerToken: string;
  let officeToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    officeToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);
    projectId = await seededProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  describe("AC-798: sign issues no PUT for anything but the caller's own pending upload", () => {
    function expectRefused(res: { statusCode: number; json: () => Record<string, unknown> }) {
      expect(res.statusCode).toBe(404);
      expect(res.json().originalUpload).toBeUndefined();
    }

    it("refuses another user's pending upload", async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      const body = objectBody(init.originalHeader, 120_000);

      expectRefused(await signAttachment(officeToken, projectId, init.attachment.id, body));
      expect(await statusOf(init.attachment.id)).toBe('pending');
    });

    it('refuses a second sign of the same upload', async () => {
      // A second URL could store other bytes over the object complete verifies.
      const initBody = photoInitBody();
      const init = await initAttachment(ownerToken, projectId, initBody);
      const original = objectBody(init.originalHeader, 120_000);
      const thumbnail = objectBody(init.thumbnailHeader!, 6_000);
      const first = await signAttachment(
        ownerToken,
        projectId,
        init.attachment.id,
        original,
        thumbnail,
      );
      expect(first.statusCode, first.body).toBe(200);

      expectRefused(
        await signAttachment(
          ownerToken,
          projectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
          objectBody(init.thumbnailHeader!, 6_000),
        ),
      );
      expect(await statusOf(init.attachment.id)).toBe('pending');
    });

    it('signs one of two concurrent requests for the same upload', async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      const sign = () =>
        signAttachment(
          ownerToken,
          projectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
          objectBody(init.thumbnailHeader!, 6_000),
        );
      // Both read the upload as unsigned, then wait for its row: a lock held
      // here releases them together.
      const { responses } = await getDb().transaction(async (tx) => {
        await tx.execute(
          sql`SELECT 1 FROM attachments WHERE id = ${init.attachment.id} FOR UPDATE`,
        );
        const pending = Promise.all([sign(), sign()]);
        await vi.waitFor(
          async () => {
            const blocked = await getDb().execute(sql`
              SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
            expect(blocked.rows, 'signs waiting for the row').toHaveLength(2);
          },
          { timeout: 3_000, interval: 20 },
        );
        return { responses: pending };
      });
      const statuses = (await responses).map((res) => res.statusCode);
      expect(statuses.sort()).toEqual([200, 404]);
    });

    it('refuses a completed upload', async () => {
      const { init } = await uploadAttachment(ownerToken, projectId, photoInitBody());
      const replacement = objectBody(init.originalHeader, 120_000);
      expectRefused(await signAttachment(ownerToken, projectId, init.attachment.id, replacement));
    });

    it("refuses a pending upload addressed through another project's URL", async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      const other = (await seededProjectIds(ownerToken)).find((row) => row.id !== projectId);
      if (!other) throw new Error('seed has a single project');
      const otherProjectId = other.id;
      expectRefused(
        await signAttachment(
          ownerToken,
          otherProjectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
        ),
      );
    });

    it('refuses an upload in the Papierkorb', async () => {
      const { init } = await uploadAttachment(ownerToken, projectId, photoInitBody());
      const hide = await authDelete(
        ownerToken,
        `/api/projects/${projectId}/attachments/${init.attachment.id}`,
      );
      expect(hide.statusCode).toBe(204);

      expectRefused(
        await signAttachment(
          ownerToken,
          projectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
        ),
      );
    });

    it('refuses an upload on an archived project', async () => {
      const customers = (await authGet(ownerToken, '/api/customers')).json();
      const customerId = (customers.customers ?? customers.data)[0].id as string;
      const created = await authPost(ownerToken, '/api/projects', {
        number: `${year}-SGN-ARCH`,
        title: 'Archived before sign',
        customerId,
      });
      expect(created.statusCode).toBe(201);
      const archivedProjectId = created.json().id as string;
      const init = await initAttachment(ownerToken, archivedProjectId, photoInitBody());
      const archive = await authDelete(ownerToken, `/api/projects/${archivedProjectId}`);
      expect(archive.statusCode).toBe(200);

      expectRefused(
        await signAttachment(
          ownerToken,
          archivedProjectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
        ),
      );
    });

    it('refuses an upload older than the orphan-reaper TTL', async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      const ttlMinutes =
        getEnv().ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES ?? ATTACHMENT_CONFIG.orphanReaperTtlMinutes;
      await getDb()
        .update(attachments)
        .set({ createdAt: sql`now() - make_interval(mins => ${ttlMinutes + 1})` })
        .where(eq(attachments.id, init.attachment.id));

      expectRefused(
        await signAttachment(
          ownerToken,
          projectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
        ),
      );
    });

    it('refuses an upload within a minute of the orphan-reaper TTL', async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      const ttlMinutes =
        getEnv().ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES ?? ATTACHMENT_CONFIG.orphanReaperTtlMinutes;
      await getDb()
        .update(attachments)
        .set({ createdAt: sql`now() - make_interval(secs => ${ttlMinutes * 60 - 30})` })
        .where(eq(attachments.id, init.attachment.id));
      if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');

      expectRefused(
        await signAttachment(
          ownerToken,
          projectId,
          init.attachment.id,
          objectBody(init.originalHeader, 120_000),
          objectBody(init.thumbnailHeader, 6_000),
        ),
      );
    });
  });

  it('AC-767: sign issues no PUT to a worker taken off the project after init', async () => {
    const workerToken = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);
    const init = await initAttachment(workerToken, projectId, photoInitBody());
    const sign = () =>
      signAttachment(
        workerToken,
        projectId,
        init.attachment.id,
        objectBody(init.originalHeader, 120_000),
        objectBody(init.thumbnailHeader!, 6_000),
      );
    const [worker] = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, SEED_USERS.worker1.username));
    const assignment = { projectId, userId: worker!.id };
    const removed = await getDb()
      .delete(projectWorkers)
      .where(and(eq(projectWorkers.projectId, projectId), eq(projectWorkers.userId, worker!.id)))
      .returning();
    expect(removed).toHaveLength(1);

    try {
      const res = await sign();
      expect(res.statusCode).toBe(404);
      expect(res.json().originalUpload).toBeUndefined();
    } finally {
      await getDb().insert(projectWorkers).values(assignment);
    }
    // Nothing but the assignment stood in the way.
    expect((await sign()).statusCode).toBe(200);
  });

  // Uncited: a short-lived URL limits what a leaked one is worth.
  it('signs a fresh upload for at most 60 seconds', async () => {
    const init = await initAttachment(ownerToken, projectId, photoInitBody());
    if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');
    const res = await signAttachment(
      ownerToken,
      projectId,
      init.attachment.id,
      objectBody(init.originalHeader, 120_000),
      objectBody(init.thumbnailHeader, 6_000),
    );
    expect(res.statusCode, res.body).toBe(200);
    const signed = res.json() as SignedUpload;
    for (const upload of [signed.originalUpload, signed.thumbnailUpload]) {
      const expiresSeconds = Number(new URL(upload!.url).searchParams.get('X-Amz-Expires'));
      expect(expiresSeconds).toBeGreaterThan(0);
      expect(expiresSeconds).toBeLessThanOrEqual(60);
    }
  });

  it('AC-798: the signed PUT expires a minute before the orphan-reaper TTL', async () => {
    // A PUT that outlives its row would store an object nothing refers to;
    // the provider checks expiry when a PUT starts, so one started at
    // expiry still gets a minute to finish before the reaper runs.
    const init = await initAttachment(ownerToken, projectId, photoInitBody());
    const ttlMinutes =
      getEnv().ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES ?? ATTACHMENT_CONFIG.orphanReaperTtlMinutes;
    // 90 s before the TTL: 30 s before the margin, below the 60 s default
    // expiry, so a fixed-expiry or TTL-capped URL fails.
    await getDb()
      .update(attachments)
      .set({ createdAt: sql`now() - make_interval(secs => ${ttlMinutes * 60 - 90})` })
      .where(eq(attachments.id, init.attachment.id));

    if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');

    const res = await signAttachment(
      ownerToken,
      projectId,
      init.attachment.id,
      objectBody(init.originalHeader, 120_000),
      objectBody(init.thumbnailHeader, 6_000),
    );
    expect(res.statusCode, res.body).toBe(200);
    const signed = res.json() as SignedUpload;
    for (const upload of [signed.originalUpload, signed.thumbnailUpload]) {
      const expiresSeconds = Number(new URL(upload!.url).searchParams.get('X-Amz-Expires'));
      expect(expiresSeconds).toBeGreaterThan(0);
      expect(expiresSeconds).toBeLessThanOrEqual(30);
    }
  });

  describe('AC-796: complete refuses an object that does not carry its own wrapped key', () => {
    async function expectCompleteRefused(attachmentId: string) {
      const res = await authPost(
        ownerToken,
        `/api/projects/${projectId}/attachments/${attachmentId}/complete`,
      );
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('CONFLICT');
      expect(await statusOf(attachmentId)).toBe('pending');
    }

    it("refuses an original that carries the thumbnail's header", async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');
      // Both PQ envelopes are the same length, so only the header check can tell.
      expect(init.thumbnailHeader.length).toBe(init.originalHeader.length);

      await signAndPut(
        ownerToken,
        projectId,
        init,
        objectBody(init.thumbnailHeader, 120_000),
        objectBody(init.thumbnailHeader, 6_000),
      );
      await expectCompleteRefused(init.attachment.id);
    });

    it("refuses a thumbnail that carries the original's header", async () => {
      const init = await initAttachment(ownerToken, projectId, photoInitBody());
      if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');

      await signAndPut(
        ownerToken,
        projectId,
        init,
        objectBody(init.originalHeader, 120_000),
        objectBody(init.originalHeader, 6_000),
      );
      await expectCompleteRefused(init.attachment.id);
    });

    it('refuses a pending row stamped with the legacy format version', async () => {
      // Only version 2 is uploaded; a version-1 row has no header to match.
      const initBody = photoInitBody();
      const init = await initAttachment(ownerToken, projectId, initBody);
      await stageObjects(ownerToken, projectId, init, initBody);
      await getDb()
        .update(attachments)
        .set({ wrappedDekVersion: 1 })
        .where(eq(attachments.id, init.attachment.id));
      await expectCompleteRefused(init.attachment.id);
    });

    it('refuses a body of the right size without a header', async () => {
      const init = await initAttachment(
        ownerToken,
        projectId,
        photoInitBody({ hasThumbnail: false }),
      );
      const headerless = objectBody(Buffer.alloc(init.originalHeader.length), 120_000);

      await signAndPut(ownerToken, projectId, init, headerless);
      await expectCompleteRefused(init.attachment.id);
    });
  });
});
