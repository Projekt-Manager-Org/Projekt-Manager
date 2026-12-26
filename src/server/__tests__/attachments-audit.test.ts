/** What the audit log must not say about an attachment (verification.md §15.26). */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { authDelete, authPost, getDb, login, startApp, stopApp } from '../../test/api-helpers.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import { uploadAttachment } from '../../test/fixtures/attachmentUpload.js';
import { createProject, succeeded } from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { attachments, auditLog } from '../db/schema.js';
import { runAttachmentHiddenReaper } from '../services/attachment-hidden-reaper.js';

beforeAll(() => startApp());
afterAll(stopApp);

it('AC-240: no entry of an attachment carries a wrapped key — complete, hide, restore, purge', async () => {
  const owner = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
  const project = await createProject(owner, 'anfrage');
  // A photo has both keys.
  const { id } = (await uploadAttachment(owner, project.id, photoInitBody())).init.attachment;
  const [keys] = await getDb()
    .select({ content: attachments.wrappedDek, thumbnail: attachments.wrappedThumbDek })
    .from(attachments)
    .where(eq(attachments.id, id));
  expect(keys).toEqual({ content: expect.any(String), thumbnail: expect.any(String) });

  const url = `/api/projects/${project.id}/attachments/${id}`;
  succeeded(await authDelete(owner, url));
  succeeded(await authPost(owner, `${url}/restore`));
  succeeded(await authDelete(owner, url));
  await runAttachmentHiddenReaper({
    db: getDb(),
    logger: { info: () => {}, error: () => {} },
    ttlMinutes: 1,
    now: new Date(Date.now() + 2 * 60_000),
  });

  const entries = await getDb()
    .select()
    .from(auditLog)
    .where(eq(auditLog.entityId, id))
    .orderBy(asc(auditLog.createdAt));
  expect(entries.map((e) => e.action)).toEqual([
    'attachment:add',
    'attachment:hide',
    'attachment:restore',
    'attachment:hide',
    'attachment:purge',
  ]);
  for (const { action, payload } of entries) {
    const json = JSON.stringify(payload);
    // By name in either spelling, and by value under any name.
    expect(json, action).not.toMatch(/wrapped_?(thumb_?)?dek/i);
    expect(json, action).not.toContain(keys!.content);
    expect(json, action).not.toContain(keys!.thumbnail);
  }
});
