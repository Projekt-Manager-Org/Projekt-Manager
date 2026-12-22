/**
 * Thumbnail stored size under ADR-0024 § Init flow (AC-402): the server
 * derives the thumbnail object's size from its plaintext size and the
 * header it issues, persists it on the row, and re-asserts it against
 * HEAD at `complete()`. Without the complete-side check the SigV4
 * `Content-Length` pin would be the sole defence for the thumb key.
 *
 * The mismatch arm seeds the thumbnail directly, bypassing SigV4, so the
 * complete-side check is exercised in isolation. In both refused arms the
 * original is stored as signed, so only the thumbnail is wrong.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  initAttachment,
  objectBody,
  putSigned,
  signAttachment,
  type InitResult,
  type SignedUpload,
} from '../../test/fixtures/attachmentUpload.js';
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

  /** Sign the upload and store its original as declared; the thumbnail is left to the test. */
  async function storeOriginalOnly(): Promise<InitResult & { thumbnailHeader: Buffer }> {
    const init = await initAttachment(
      ownerToken,
      projectId,
      photoInitBody({ thumbSizeBytes: 8000 }),
    );
    const { thumbnailHeader } = init;
    if (!thumbnailHeader) throw new Error('photo init returned no thumbnail header');
    const original = objectBody(init.originalHeader, 120_000);
    const signed = await signAttachment(
      ownerToken,
      projectId,
      init.attachment.id,
      original,
      objectBody(thumbnailHeader, 8000),
    );
    expect(signed.statusCode, signed.body).toBe(200);
    await putSigned((signed.json() as SignedUpload).originalUpload, original);
    return { ...init, thumbnailHeader };
  }

  async function complete(attachmentId: string) {
    return authPost(ownerToken, `/api/projects/${projectId}/attachments/${attachmentId}/complete`);
  }

  it.each([
    ['one byte short', 7999],
    ['one byte long', 8001],
  ])('AC-402: refuses a stored thumbnail %s; the row stays pending', async (_label, size) => {
    const { attachment, thumbnailHeader } = await storeOriginalOnly();
    const wrappedDek = thumbnailHeader.subarray(4).toString('base64');
    const s = storage();
    // `upload` prepends the header it builds from the envelope.
    const putThumbnail = (plaintextSize: number) =>
      s.upload(
        attachment.thumbKey!,
        crypto.randomBytes(plaintextSize + GCM_OVERHEAD_BYTES),
        'application/octet-stream',
        { wrappedDek },
      );
    await putThumbnail(size);

    const res = await complete(attachment.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');
    expect(await fetchAttachmentStatus(attachment.id)).toBe('pending');

    // Nothing but the size stood in the way.
    await putThumbnail(8000);
    expect((await complete(attachment.id)).statusCode).toBe(200);
  });

  it('AC-402: refuses an upload whose thumbnail is missing; the row stays pending', async () => {
    const { attachment } = await storeOriginalOnly();

    const res = await complete(attachment.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CONFLICT');
    expect(await fetchAttachmentStatus(attachment.id)).toBe('pending');
  });
});
