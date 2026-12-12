/**
 * The browser's upload sequence for integration tests (ADR-0024 § Init
 * flow): `init` returns each object's header, the client builds the body
 * (header || ciphertext), `sign` signs the PUT against the body's MD5,
 * the PUT stores it, `complete` checks it.
 *
 * Bodies are random bytes of the right length, not real ciphertext:
 * these helpers drive the upload protocol, not decryption.
 */

import crypto from 'node:crypto';
import { authPost } from '../api-helpers.js';
import { GCM_OVERHEAD_BYTES } from '../../domain/clientEncryption.js';
import { md5Base64, presignedPut, type PresignedUpload } from './presignedPut.js';

export interface InitResult {
  attachment: { id: string; originalKey: string; thumbKey: string | null; status: string };
  /** Header (length prefix + wrapped envelope) the original's body must start with. */
  originalHeader: Buffer;
  /** Same for the thumbnail; photos only. */
  thumbnailHeader?: Buffer;
}

export interface SignedUpload {
  originalUpload: PresignedUpload;
  thumbnailUpload?: PresignedUpload;
}

/** POST `init`; fails the test unless it returns 201. */
export async function initAttachment(
  token: string,
  projectId: string,
  initBody: Record<string, unknown>,
): Promise<InitResult> {
  const res = await authPost(token, `/api/projects/${projectId}/attachments/init`, initBody);
  if (res.statusCode !== 201) {
    throw new Error(`init returned ${res.statusCode}: ${res.body}`);
  }
  const json = res.json();
  return {
    attachment: json.attachment,
    originalHeader: Buffer.from(json.originalHeader, 'base64'),
    ...(json.thumbnailHeader
      ? { thumbnailHeader: Buffer.from(json.thumbnailHeader, 'base64') }
      : {}),
  };
}

/** A body as the browser builds it: `header`, then the ciphertext of `plaintextSize` bytes. */
export function objectBody(header: Buffer, plaintextSize: number): Buffer {
  return Buffer.concat([header, crypto.randomBytes(plaintextSize + GCM_OVERHEAD_BYTES)]);
}

/** POST `sign` with the MD5 of each body; returns the raw response. */
export function signAttachment(
  token: string,
  projectId: string,
  attachmentId: string,
  original: Buffer,
  thumbnail?: Buffer,
) {
  return authPost(token, `/api/projects/${projectId}/attachments/${attachmentId}/sign`, {
    contentMd5: md5Base64(original),
    ...(thumbnail ? { thumbContentMd5: md5Base64(thumbnail) } : {}),
  });
}

/** PUT `body` through a signed descriptor; fails the test on a non-2xx answer. */
export async function putSigned(descriptor: PresignedUpload, body: Buffer): Promise<void> {
  const res = await presignedPut(descriptor, body);
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`PUT returned ${res.status}: ${text}`);
  }
}

/**
 * sign + PUT the given bodies for an initialised upload; fails the test
 * unless `sign` returns 200.
 */
export async function signAndPut(
  token: string,
  projectId: string,
  init: InitResult,
  original: Buffer,
  thumbnail?: Buffer,
): Promise<void> {
  const res = await signAttachment(token, projectId, init.attachment.id, original, thumbnail);
  if (res.statusCode !== 200) {
    throw new Error(`sign returned ${res.statusCode}: ${res.body}`);
  }
  const signed = res.json() as SignedUpload;
  await putSigned(signed.originalUpload, original);
  if (thumbnail) {
    if (!signed.thumbnailUpload) throw new Error('sign returned no thumbnail descriptor');
    await putSigned(signed.thumbnailUpload, thumbnail);
  }
}

/**
 * sign + PUT well-formed bodies for an initialised upload, sized from its
 * init body (`sizeBytes`, `thumbSizeBytes`); leaves the row `pending`.
 */
export async function stageObjects(
  token: string,
  projectId: string,
  init: InitResult,
  initBody: Record<string, unknown>,
): Promise<{ original: Buffer; thumbnail?: Buffer }> {
  const original = objectBody(init.originalHeader, initBody.sizeBytes as number);
  const thumbnail = init.thumbnailHeader
    ? objectBody(init.thumbnailHeader, initBody.thumbSizeBytes as number)
    : undefined;
  await signAndPut(token, projectId, init, original, thumbnail);
  return { original, ...(thumbnail ? { thumbnail } : {}) };
}

/**
 * The whole sequence with well-formed bodies: init, sign, PUT, complete.
 * Fails the test unless every step succeeds.
 */
export async function uploadAttachment(
  token: string,
  projectId: string,
  initBody: Record<string, unknown>,
): Promise<{ init: InitResult; original: Buffer; thumbnail?: Buffer }> {
  const init = await initAttachment(token, projectId, initBody);
  const { original, thumbnail } = await stageObjects(token, projectId, init, initBody);
  const res = await authPost(
    token,
    `/api/projects/${projectId}/attachments/${init.attachment.id}/complete`,
  );
  if (res.statusCode !== 200) {
    throw new Error(`complete returned ${res.statusCode}: ${res.body}`);
  }
  return { init, original, ...(thumbnail ? { thumbnail } : {}) };
}
