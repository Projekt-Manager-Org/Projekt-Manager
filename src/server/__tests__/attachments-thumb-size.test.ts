/**
 * Thumbnail stored size under ADR-0024 § Init flow (AC-402): the server
 * derives the thumbnail object's size from its plaintext size and the
 * header it issues, persists it on the row, and re-asserts it against
 * HEAD at `complete()`. Without the complete-side check the SigV4
 * `Content-Length` pin would be the sole defence for the thumb key.
 *
 * The mismatch arm seeds storage directly, bypassing SigV4, so the
 * complete-side check is exercised in isolation.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import { TEST_OBJECT_ENVELOPE } from '../../test/fixtures/objectEnvelope.js';
import { initAttachment, objectBody } from '../../test/fixtures/attachmentUpload.js';
import { GCM_OVERHEAD_BYTES } from '../../domain/clientEncryption.js';

const year = new Date().getFullYear();

function storage() {
  const env = getEnv();
  return createStorageClientFromEnv(env);
}

async function seededProjectIdForOwner(ownerToken: string): Promise<string> {
  // Owner is unscoped; YYYY-007 is a known seeded project also reachable
  // by worker1 (used here for parity with attachments-routes.test.ts).
  const res = await authGet(ownerToken, '/api/projects?limit=200');
  const p = (res.json().data as { id: string; number: string }[]).find(
    (row) => row.number === `${year}-007`,
  );
  if (!p) throw new Error(`seed missing ${year}-007`);
  return p.id;
}

async function fetchAttachmentStatus(id: string): Promise<string | null> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(sql`SELECT status FROM attachments WHERE id = ${id} LIMIT 1`);
    const row = res.rows[0] as { status: string } | undefined;
    return row?.status ?? null;
  } finally {
    await pool.end();
  }
}

async function fetchPersistedThumbSize(id: string): Promise<number | null> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(
      sql`SELECT ciphertext_thumb_size_bytes FROM attachments WHERE id = ${id} LIMIT 1`,
    );
    const row = res.rows[0] as { ciphertext_thumb_size_bytes: number | string | null } | undefined;
    if (!row || row.ciphertext_thumb_size_bytes === null) return null;
    // bigint columns come back as string for some drivers; coerce.
    return typeof row.ciphertext_thumb_size_bytes === 'string'
      ? Number(row.ciphertext_thumb_size_bytes)
      : row.ciphertext_thumb_size_bytes;
  } finally {
    await pool.end();
  }
}

describe('Attachment thumbnail stored size', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    projectId = await seededProjectIdForOwner(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-402: persists the thumbnail size the system issues — header plus ciphertext', async () => {
    const init = await initAttachment(
      ownerToken,
      projectId,
      photoInitBody({ thumbSizeBytes: 8000 }),
    );
    if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');

    expect(await fetchPersistedThumbSize(init.attachment.id)).toBe(
      init.thumbnailHeader.length + 8000 + GCM_OVERHEAD_BYTES,
    );
  });

  it('AC-402: returns 409 CONFLICT and leaves the row pending when the stored thumbnail size differs', async () => {
    const init = await initAttachment(
      ownerToken,
      projectId,
      photoInitBody({ thumbSizeBytes: 8000 }),
    );
    if (!init.thumbnailHeader || !init.attachment.thumbKey) {
      throw new Error('photo init returned no thumbnail');
    }
    const s = storage();
    // The original is well-formed, so the failure comes from the thumbnail alone.
    await s.upload(
      init.attachment.originalKey,
      objectBody(init.originalHeader, 120_000),
      'application/octet-stream',
      TEST_OBJECT_ENVELOPE,
    );
    await s.upload(
      init.attachment.thumbKey,
      objectBody(init.thumbnailHeader, 7999),
      'application/octet-stream',
      TEST_OBJECT_ENVELOPE,
    );

    const res = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/${init.attachment.id}/complete`,
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');
    expect(await fetchAttachmentStatus(init.attachment.id)).toBe('pending');
  });
});
