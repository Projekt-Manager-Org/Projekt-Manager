/**
 * End-to-end coverage of the presigned PUT flow against the storage emulator.
 *
 * Most integration tests seed bytes via `storage.upload()`; this file
 * fires real `fetch()` PUTs with exactly the URL + headers `sign`
 * returns, so the SigV4 / signed-headers / Content-MD5 binding is
 * exercised. The signed triplet pins the stored body (ADR-0024 § Init
 * flow): sentinel `application/octet-stream`, the size the server
 * derives (header + ciphertext), the body's MD5.
 *
 *   1. Happy path — original and thumbnail PUT through their signed
 *      URLs, `complete()` flips the row to `ready`. Uncited: it shows
 *      that the refusals below come from the difference alone.
 *   2. AC-399 — a PUT whose digest, size or key differs from the signed
 *      descriptor is rejected by storage. The metadata arm lives in
 *      `storage-object-metadata.test.ts`.
 *
 * The storage emulator must be running locally (docker compose up storage).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  freshDekMaterial,
  md5Base64,
  presignedPut,
  type PresignedUpload,
} from '../../test/fixtures/presignedPut.js';
import {
  initAttachment,
  objectBody,
  putSigned,
  signAttachment,
  type SignedUpload,
} from '../../test/fixtures/attachmentUpload.js';
import { getEnv } from '../config/env.js';
import { StorageObjectNotFoundError } from '../storage/client.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';

const year = new Date().getFullYear();

function storage() {
  return createStorageClientFromEnv(getEnv());
}

async function seededProjectId(ownerToken: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?limit=200');
  const p = (res.json().data as { id: string; number: string }[]).find(
    (row) => row.number === `${year}-007`,
  );
  if (!p) throw new Error(`seed missing ${year}-007`);
  return p.id;
}

describe('Attachment presigned PUT — real upload against the storage emulator', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    projectId = await seededProjectId(ownerToken);
  });

  afterAll(async () => {
    await stopApp();
  });

  // ---------------------------------------------------------------
  // Happy path — exercise the full presigned PUT flow end-to-end.
  // The whole point of the file: no `storage.upload()` shortcut, the
  // signed URL + headers are what the browser would actually send.
  //
  // With encryption (ADR-0024) the body is header || ciphertext, and the
  // headers `sign` returns pin it:
  //   Content-Type   == application/octet-stream (sentinel)
  //   Content-Length == the body length the server derives
  //   Content-MD5    == the MD5 sent to `sign`
  // ---------------------------------------------------------------
  it('PUTs original + thumbnail through the signed URLs and completes the row', async () => {
    const init = await initAttachment(
      ownerToken,
      projectId,
      photoInitBody({
        sizeBytes: 152,
        thumbSizeBytes: 92,
        dekMaterial: freshDekMaterial(),
        thumbDekMaterial: freshDekMaterial(),
      }),
    );
    expect(init.attachment.status).toBe('pending');
    if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');
    const original = objectBody(init.originalHeader, 152);
    const thumbnail = objectBody(init.thumbnailHeader, 92);

    const signRes = await signAttachment(
      ownerToken,
      projectId,
      init.attachment.id,
      original,
      thumbnail,
    );
    expect(signRes.statusCode).toBe(200);
    const signed = signRes.json() as SignedUpload;
    if (!signed.thumbnailUpload) throw new Error('sign returned no thumbnail descriptor');

    // The signed triplet pins the stored body: sentinel type, the size
    // the server derived (header + ciphertext), the body's own MD5.
    expect(signed.originalUpload.headers['Content-Type']).toBe('application/octet-stream');
    expect(signed.thumbnailUpload.headers['Content-Type']).toBe('application/octet-stream');
    expect(signed.originalUpload.headers['Content-Length']).toBe(String(original.length));
    expect(signed.thumbnailUpload.headers['Content-Length']).toBe(String(thumbnail.length));
    expect(signed.originalUpload.headers['Content-MD5']).toBe(md5Base64(original));
    expect(signed.thumbnailUpload.headers['Content-MD5']).toBe(md5Base64(thumbnail));

    await putSigned(signed.originalUpload, original);
    await putSigned(signed.thumbnailUpload, thumbnail);

    const completeRes = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/${init.attachment.id}/complete`,
    );
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json().status).toBe('ready');
  });

  // ---------------------------------------------------------------
  // Negative — the signature binds the URL to the issued key and to the
  // declared size and digest. Each arm sends a body that is internally
  // consistent (its own Content-MD5), so only the signature can refuse
  // it; nothing lands under either key.
  // ---------------------------------------------------------------
  describe('AC-399: object storage rejects a PUT that differs from the issued descriptor', () => {
    /** init + sign a single-blob upload; returns the issued key, its body and descriptor. */
    async function signedFor() {
      const init = await initAttachment(
        ownerToken,
        projectId,
        photoInitBody({ sizeBytes: 132, dekMaterial: freshDekMaterial(), hasThumbnail: false }),
      );
      const declared = objectBody(init.originalHeader, 132);
      const res = await signAttachment(ownerToken, projectId, init.attachment.id, declared);
      expect(res.statusCode).toBe(200);
      return {
        key: init.attachment.originalKey,
        declared,
        descriptor: (res.json() as SignedUpload).originalUpload,
      };
    }

    /** PUT `body` under the descriptor, with a Content-MD5 that matches `body`. */
    function putWithOwnDigest(descriptor: PresignedUpload, body: Buffer) {
      return presignedPut(
        { ...descriptor, headers: { ...descriptor.headers, 'Content-MD5': md5Base64(body) } },
        body,
      );
    }

    /** Signature-layer refusal: the code is provider-agnostic, the status is not. */
    async function expectSignatureRefusal(putRes: Response) {
      expect(await putRes.text()).toMatch(/<Code>(AccessDenied|SignatureDoesNotMatch)<\/Code>/);
    }

    it('rejects a body whose digest differs from the declared one', async () => {
      const { key, declared, descriptor } = await signedFor();
      const tampered = Buffer.from(declared);
      tampered[declared.length - 1] ^= 0xff; // same size, different digest

      await expectSignatureRefusal(await putWithOwnDigest(descriptor, tampered));
      await expect(storage().headObject(key)).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    });

    it('rejects a body whose size differs from the declared size', async () => {
      const { key, declared, descriptor } = await signedFor();

      await expectSignatureRefusal(
        await putWithOwnDigest(descriptor, Buffer.concat([declared, Buffer.from([0])])),
      );
      await expect(storage().headObject(key)).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    });

    it('rejects a PUT to a key other than the issued one', async () => {
      const { key: issuedKey, declared, descriptor } = await signedFor();
      const forgedKey = issuedKey.replace(/[^/]+\.orig$/, `${crypto.randomUUID()}.orig`);
      expect(forgedKey).not.toBe(issuedKey);

      const url = new URL(descriptor.url);
      expect(url.pathname.endsWith(issuedKey)).toBe(true);
      url.pathname = url.pathname.slice(0, -issuedKey.length) + forgedKey;
      const putRes = await presignedPut({ ...descriptor, url: url.toString() }, declared);
      await expectSignatureRefusal(putRes);
      await expect(storage().headObject(forgedKey)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
    });
  });
});
