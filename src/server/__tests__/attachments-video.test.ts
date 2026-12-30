/**
 * Videos as attachments (data-model.md §5.13): what sets them apart from a
 * photo is their size cap; they keep a thumbnail like one. Hiding, restoring,
 * purging and exporting do not look at the kind.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPost } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { photoInitBody, type InitOverrides } from '../../test/fixtures/attachmentInit.js';
import { uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';

const videoInit = (overrides: InitOverrides = {}) =>
  photoInitBody({
    fileName: 'clip.mp4',
    mimeType: 'video/mp4',
    label: 'sonstiges',
    ...overrides,
  });

describe('videos', () => {
  let token: string;
  let attachmentsUrl: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    const projects = (await authGet(token, '/api/projects')).json().data as { id: string }[];
    projectId = projects[0]!.id;
    attachmentsUrl = `/api/projects/${projectId}/attachments`;
  });

  afterAll(async () => {
    await stopApp();
  });

  const list = async () => (await authGet(token, attachmentsUrl)).json().data as { id: string }[];

  it('AC-397, AC-416: a video larger than any photo is stored, listed as a video, and delivered with its thumbnail', async () => {
    const sizeBytes = ATTACHMENT_CONFIG.perFileCapBytes + 1;
    const { init, original, thumbnail } = await uploadAttachment(
      token,
      projectId,
      videoInit({ sizeBytes }),
    );
    const { id } = init.attachment;

    expect((await list()).find((a) => a.id === id)).toMatchObject({
      kind: 'video',
      mimeType: 'video/mp4',
      sizeBytes,
      hasThumbnail: true,
    });

    const stored = async (url: string) => Buffer.from(await (await fetch(url)).arrayBuffer());
    for (const [variant, body, mimeType] of [
      ['original', original, 'video/mp4'],
      ['thumbnail', thumbnail!, 'image/webp'],
    ] as const) {
      const res = await authGet(token, `${attachmentsUrl}/${id}/download-url?variant=${variant}`);
      expect(res.statusCode, variant).toBe(200);
      expect(res.json().mimeType).toBe(mimeType);
      expect((await stored(res.json().url)).equals(body), variant).toBe(true);
    }
  });

  it('AC-398: accepts a video of exactly the video cap, rejects one byte more', async () => {
    const cap = ATTACHMENT_CONFIG.videoCapBytes;
    const init = (sizeBytes: number) =>
      authPost(token, `${attachmentsUrl}/init`, videoInit({ sizeBytes }));
    expect((await init(cap)).statusCode).toBe(201);

    const res = await init(cap + 1);

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Video zu groß. Bitte ein kürzeres aufnehmen.',
    });
  });
});
