/**
 * AC-439, AC-440 — self-describing objects (ADR-0024).
 *
 * Every object the app writes starts with the version-2 header of its
 * own DEK's wrapped envelope and carries the format version as object
 * metadata — no `wrapped-dek` metadata; a rendered invoice PDF also
 * carries its number. The header equals the row's envelope, so the
 * object decrypts with the binary keyring even when the row is lost to a
 * Layer 2 restore.
 *
 * Writers covered here: the browser's presigned PUT (original +
 * thumbnail, including the rejection of a PUT that omits or alters the
 * metadata), invoice issuance and cancellation, and the Papierkorb
 * restore (`copyFromVersion`). The import job's writes are pinned in
 * `data-exchange-import-archive.test.ts`.
 *
 * Objects are read with raw S3 commands (`storageObjectMetadata.ts`), not
 * the app's storage client, so the assertions are independent of the
 * code under test. Runs against the storage emulator.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  startApp,
  stopApp,
  getDb,
  login,
  authGet,
  authPost,
  authDelete,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  freshDekMaterial,
  presignedPut,
  type PresignedUpload,
} from '../../test/fixtures/presignedPut.js';
import {
  initAttachment,
  objectBody,
  signAttachment,
  uploadAttachment,
  type SignedUpload,
} from '../../test/fixtures/attachmentUpload.js';
import {
  expectSelfDescribing,
  META_INVOICE_NUMBER,
  META_WRAPPED_DEK_VERSION,
} from '../../test/storageObjectMetadata.js';
import { attachments } from '../db/schema.js';

const year = new Date().getFullYear();
const META_HEADER_PREFIX = 'x-amz-meta-';

/**
 * Strip every `x-amz-meta-*` the descriptor carries — from the headers and
 * from the URL query alike, so the arm holds whichever way the metadata is
 * signed into the PUT.
 */
function withoutMetadata(descriptor: PresignedUpload): PresignedUpload {
  const url = new URL(descriptor.url);
  for (const name of [...url.searchParams.keys()]) {
    if (name.toLowerCase().startsWith(META_HEADER_PREFIX)) url.searchParams.delete(name);
  }
  const headers = Object.fromEntries(
    Object.entries(descriptor.headers).filter(
      ([name]) => !name.toLowerCase().startsWith(META_HEADER_PREFIX),
    ),
  );
  return { url: url.toString(), headers };
}

/** Replace one metadata value — header or query parameter. */
function withAltered(name: string, forged: string) {
  const target = `${META_HEADER_PREFIX}${name}`;
  return (descriptor: PresignedUpload): PresignedUpload => {
    const url = new URL(descriptor.url);
    for (const param of [...url.searchParams.keys()]) {
      if (param.toLowerCase() === target) url.searchParams.set(param, forged);
    }
    const headers = Object.fromEntries(
      Object.entries(descriptor.headers).map(([header, value]) =>
        header.toLowerCase() === target ? [header, forged] : [header, value],
      ),
    );
    return { url: url.toString(), headers };
  };
}

async function readRow(id: string) {
  const rows = await getDb().select().from(attachments).where(eq(attachments.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(`attachment row ${id} missing`);
  return row;
}

describe('AC-439: every written object starts with its own wrapped envelope', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const res = await authGet(ownerToken, '/api/projects?limit=200');
    const project = (res.json().data as { id: string; number: string }[]).find(
      (row) => row.number === `${year}-007`,
    );
    if (!project) throw new Error(`seed missing ${year}-007`);
    projectId = project.id;
  });

  afterAll(async () => {
    await stopApp();
  });

  const PHOTO = { sizeBytes: 152, thumbSizeBytes: 92 };

  function photoBody() {
    return photoInitBody({
      ...PHOTO,
      dekMaterial: freshDekMaterial(),
      thumbDekMaterial: freshDekMaterial(),
    });
  }

  it('presigned PUT: original and thumbnail each start with their own envelope header', async () => {
    const { init } = await uploadAttachment(ownerToken, projectId, photoBody());
    const row = await readRow(init.attachment.id);

    expect(row.wrappedDekVersion).toBe(2);
    await expectSelfDescribing(row.originalKey, row.wrappedDek);
    await expectSelfDescribing(row.thumbKey!, row.wrappedThumbDek);
  });

  // The other blob is PUT validly, so `complete` returning 409 can only
  // mean storage refused the tampered PUT.
  const tampers = [
    ['omits the metadata', withoutMetadata],
    ['alters the envelope version', withAltered(META_WRAPPED_DEK_VERSION, '1')],
  ] as const;
  const blobs = ['originalUpload', 'thumbnailUpload'] as const;
  it.each(
    blobs.flatMap((blob) => tampers.map(([label, tamper]) => [blob, label, tamper] as const)),
  )(
    'AC-399: %s: a presigned PUT that %s is rejected; the row stays pending',
    async (blob, _label, tamper) => {
      const init = await initAttachment(ownerToken, projectId, photoBody());
      if (!init.thumbnailHeader) throw new Error('photo init returned no thumbnail header');
      const bytes = {
        originalUpload: objectBody(init.originalHeader, PHOTO.sizeBytes),
        thumbnailUpload: objectBody(init.thumbnailHeader, PHOTO.thumbSizeBytes),
      };
      const signRes = await signAttachment(
        ownerToken,
        projectId,
        init.attachment.id,
        bytes.originalUpload,
        bytes.thumbnailUpload,
      );
      expect(signRes.statusCode).toBe(200);
      const signed = signRes.json() as Required<SignedUpload>;
      for (const which of blobs) {
        const descriptor: PresignedUpload = which === blob ? tamper(signed[which]) : signed[which];
        const put = await presignedPut(descriptor, bytes[which]);
        const responseBody = await put.text();
        // Signature-layer refusal. The status is provider-specific (MinIO:
        // 400 for a missing signed header, 403 for a mismatched value);
        // the error code is not.
        if (which === blob)
          expect(responseBody, which).toMatch(/<Code>(AccessDenied|SignatureDoesNotMatch)<\/Code>/);
        else expect(put.status, which).toBe(200);
      }

      const complete = await authPost(
        ownerToken,
        `/api/projects/${projectId}/attachments/${init.attachment.id}/complete`,
      );
      expect(complete.statusCode).toBe(409);
      expect((await readRow(init.attachment.id)).status).toBe('pending');
    },
  );

  it('Papierkorb restore keeps the header on the new current version', async () => {
    const { init } = await uploadAttachment(ownerToken, projectId, photoBody());
    const id = init.attachment.id;
    const before = await readRow(id);

    const hide = await authDelete(ownerToken, `/api/projects/${projectId}/attachments/${id}`);
    expect(hide.statusCode).toBe(204);
    const restore = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/${id}/restore`,
    );
    expect(restore.statusCode).toBe(200);

    const after = await readRow(id);
    expect(after.versionId).not.toBe(before.versionId);
    await expectSelfDescribing(after.originalKey, before.wrappedDek, after.versionId!);
    await expectSelfDescribing(after.thumbKey!, before.wrappedThumbDek, after.thumbVersionId!);
  });

  it('AC-440: invoice issuance and cancellation: each PDF carries its envelope header and number', async () => {
    const pr = await authGet(ownerToken, '/api/projects?status=rechnung_faellig&limit=200');
    const project = (pr.json() as { data: { id: string }[] }).data[0];
    if (!project) throw new Error('seed missing a project in rechnung_faellig');
    const draft = await authPost(ownerToken, '/api/invoices', {
      projectId: project.id,
      lines: [
        {
          description: 'Anstrich Fassade',
          quantity: 1,
          unit: 'pauschal',
          unitPrice: 1500,
          taxRate: 19,
        },
      ],
      performanceDate: `${year}-04-10`,
    });
    expect(draft.statusCode).toBe(201);
    const issued = await authPost(ownerToken, `/api/invoices/${draft.json().id}/issue`, {
      expectedVersion: draft.json().version,
    });
    expect(issued.statusCode).toBe(200);
    const invoice = issued.json() as {
      id: string;
      number: string;
      renderedPdfBinaryDescriptorId: string;
    };

    const cancelled = await authPost(ownerToken, `/api/invoices/${invoice.id}/cancel`, {
      reason: 'Tippfehler in der Beschreibung',
    });
    expect(cancelled.statusCode).toBe(200);
    const storno = cancelled.json().storno as {
      number: string;
      renderedPdfBinaryDescriptorId: string;
    };
    expect(storno.number).not.toBe(invoice.number);

    for (const { number, renderedPdfBinaryDescriptorId } of [invoice, storno]) {
      const row = await readRow(renderedPdfBinaryDescriptorId);
      const metadata = await expectSelfDescribing(row.originalKey, row.wrappedDek);
      expect(metadata[META_INVOICE_NUMBER]).toBe(number);
    }
  });
});
