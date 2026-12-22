/**
 * API integration tests — attachment audit contract (AC-427, AC-240).
 *
 * Pins the single-write-path invariant (AC-623, ADR-0021) as it
 * applies to the attachment entity:
 *
 *   - Complete (the `pending → ready` finalize) writes exactly one
 *     `attachment:add` audit row with `entityType='attachment'`,
 *     `entityId=attachmentId`, and a payload `after` naming attachmentId,
 *     projectId, label, mimeType, sizeBytes. The owning project's
 *     display name is captured in `ancestor_entity_label` (not in the
 *     payload — AC-641), which is the single source consumed
 *     by the push composer (AC-649), the dock, and the /audit Projekt
 *     column. This is the attachment's authoritative entry into the
 *     project.
 *   - Init creates the `pending` row and writes NO audit row (the
 *     `pending-upload` audit exemption, ADR-0021). An upload abandoned before
 *     complete therefore leaves NO `attachment:add` row and never
 *     surfaces on the activity feed.
 *   - Delete (= soft-hide, ADR-0022) writes exactly one `attachment:hide`
 *     audit row with `entityType='attachment'`, `entityId=attachmentId`,
 *     and a payload `before` naming the same fields.
 *   - Restore writes exactly one `attachment:restore` audit row.
 *
 *   - AC-240: no audit payload carries a wrapped key, by column name or
 *     by value.
 *
 * Attachment is a first-class member of `AuditEntityType` (data-model.md
 * §5.10), symmetric with `project_worker`. Every attachment audit row
 * carries `entityType='attachment'` and `entityId=<attachmentId>`; the
 * owning project id lives in the payload (`after.projectId` on add,
 * `before.projectId` on remove) so the activity feed can link back to
 * the project.
 *
 * Raw-SQL attachment-row seeding is permitted here — the `__tests__/`
 * prefix is allowlisted by the architecture check (ADR-0021).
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
  authPatch,
  authDelete,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { createDatabase } from '../db/connection.js';
import { runAttachmentHiddenReaper } from '../services/attachment-hidden-reaper.js';
import { photoInitBody } from '../../test/fixtures/attachmentInit.js';
import {
  initAttachment,
  stageObjects,
  uploadAttachment,
} from '../../test/fixtures/attachmentUpload.js';

const year = new Date().getFullYear();

async function countAuditRows(): Promise<number> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(sql`SELECT COUNT(*)::int AS c FROM audit_log`);
    return (res.rows[0] as { c: number }).c;
  } finally {
    await pool.end();
  }
}

async function fetchLatestAuditRow(
  entityId: string,
  action: string,
): Promise<Record<string, unknown> | null> {
  const { db, pool } = createDatabase();
  try {
    const res = await db.execute(sql`
      SELECT id, entity_type, entity_id, action, actor_id, actor_kind,
             ancestor_entity_type, ancestor_entity_id, ancestor_entity_label, payload
      FROM audit_log
      WHERE entity_id = ${entityId} AND action = ${action}
      ORDER BY created_at DESC
      LIMIT 1
    `);
    return (res.rows[0] as Record<string, unknown>) ?? null;
  } finally {
    await pool.end();
  }
}

async function projectIdByNumber(ownerToken: string, number: string): Promise<string> {
  const res = await authGet(ownerToken, '/api/projects?limit=200');
  const p = (res.json().data as { id: string; number: string }[]).find((r) => r.number === number);
  if (!p) throw new Error(`seed missing ${number}`);
  return p.id;
}

/**
 * Fetch the owning project's `number` + `title` so a test can assert the
 * exact `projectLabel` snapshot on the `attachment:add` row equals
 * `projectAuditLabel({ number, title })` — i.e. `"<number> <title>"`.
 */
async function projectNumberTitleById(
  ownerToken: string,
  id: string,
): Promise<{ number: string; title: string }> {
  const res = await authGet(ownerToken, '/api/projects?limit=200');
  const p = (res.json().data as { id: string; number: string; title: string }[]).find(
    (r) => r.id === id,
  );
  if (!p) throw new Error(`project ${id} not found`);
  return { number: p.number, title: p.title };
}

/**
 * Upload one attachment through to `ready`, returning its id. Shared by
 * the tests that need a `ready` row carrying an `attachment:add` audit
 * row (AC-427: the row is written at complete, not at init).
 */
async function stageAndComplete(
  ownerToken: string,
  projectId: string,
  initBody: Record<string, unknown>,
): Promise<string> {
  const { init } = await uploadAttachment(ownerToken, projectId, initBody);
  return init.attachment.id;
}

describe('Attachment audit contract (AC-427)', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    projectId = await projectIdByNumber(ownerToken, `${year}-007`);
  });

  afterAll(async () => {
    await stopApp();
  });

  // -------------------------------------------------------------------
  // complete → exactly one `attachment:add` audit row (AC-427)
  //
  // The `attachment:add` row is written at the `pending → ready`
  // finalize, NOT at init. We drive init+complete, asserting init alone
  // produces zero audit rows and complete produces exactly one — and
  // that row carries the structural `payload.after` AND a non-null
  // `ancestor_entity_label` snapshot equal to `<number> <title>` (the
  // single source of the project's display name for downstream consumers
  // — push composer, dock, /audit Projekt column).
  // -------------------------------------------------------------------
  it('complete writes exactly one attachment:add row with entityType=attachment, structural payload.after, and the project-label snapshot on ancestor_entity_label', async () => {
    // Init: stage the pending row + backing bytes WITHOUT completing
    // yet, so we can pin the "init writes no audit row" leg before the
    // finalize. (We can't reuse stageAndComplete here — it completes in
    // one shot; this test needs the count between init and complete.)
    const initBody = photoInitBody({ fileName: 'vertrag-audit.jpg', sizeBytes: 4321 });
    const init = await initAttachment(ownerToken, projectId, initBody);
    const attachmentId = init.attachment.id;
    await stageObjects(ownerToken, projectId, init, initBody);

    const afterInit = await countAuditRows();

    const completeRes = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/${attachmentId}/complete`,
    );
    expect(completeRes.statusCode).toBe(200);

    // Complete writes exactly one audit row.
    const afterComplete = await countAuditRows();
    expect(afterComplete - afterInit).toBe(1);

    const row = await fetchLatestAuditRow(attachmentId, 'attachment:add');
    expect(row).not.toBeNull();
    expect(row!.entity_type).toBe('attachment');
    expect(row!.entity_id).toBe(attachmentId);
    expect(row!.action).toBe('attachment:add');
    expect(row!.actor_kind).toBe('user');
    expect(row!.actor_id).not.toBeNull();

    // Ancestor link (see `auditLog` in schema.ts). Attachment rows carry
    // `('project', projectId)` so the per-project activity feed's
    // ancestor-scoped filter picks them up alongside project and
    // project_worker rows in one indexed query.
    expect(row!.ancestor_entity_type).toBe('project');
    expect(row!.ancestor_entity_id).toBe(projectId);

    const payload = row!.payload as { after?: Record<string, unknown> };
    expect(payload.after).toBeDefined();
    expect(payload.after!.projectId).toBe(projectId);
    expect(payload.after!.attachmentId).toBe(attachmentId);
    expect(payload.after!.label).toBe('foto');
    expect(payload.after!.mimeType).toBe('image/jpeg');
    expect(payload.after!.sizeBytes).toBe(4321);

    // The owning project's display name is NOT in payload.after — the
    // single source is `ancestor_entity_label` on the audit row itself
    // (AC-641). The push composer, dock, and /audit
    // Projekt column all read from there. Assert the absence so a
    // regression that re-duplicates it into the payload is caught.
    expect(payload.after).not.toHaveProperty('projectLabel');

    // `ancestor_entity_label` MUST equal projectAuditLabel(project) =
    // `<number> <title>`. Fetch the project's number+title and assert
    // exact equality — not just presence.
    const { number, title } = await projectNumberTitleById(ownerToken, projectId);
    expect(row!.ancestor_entity_label).toBe(`${number} ${title}`);
  });

  it('AC-623: init writes zero audit rows — an abandoned upload leaves no attachment:add row', async () => {
    const before = await countAuditRows();

    // Init ONLY — no backing bytes staged, no complete call. This is an
    // upload abandoned before finalize (the orphan reaper, AC-408,
    // later removes the pending row + objects).
    const initRes = await authPost(
      ownerToken,
      `/api/projects/${projectId}/attachments/init`,
      photoInitBody({ fileName: 'abandoned-upload.jpg' }),
    );
    expect(initRes.statusCode).toBe(201);
    const attachmentId = initRes.json().attachment.id as string;

    const after = await countAuditRows();
    expect(after - before).toBe(0);
    expect(await fetchLatestAuditRow(attachmentId, 'attachment:add')).toBeNull();
  });

  // -------------------------------------------------------------------
  // delete → exactly one `attachment:hide` audit row (AC-427)
  // -------------------------------------------------------------------
  it('delete writes exactly one attachment:hide row with before payload fields', async () => {
    // Seed directly — we don't need the real upload path here; the
    // delete API takes a ready row and flips it to status='hidden'
    // (ADR-0022). Raw SQL is allowlisted under __tests__/.
    const { db, pool } = createDatabase();
    const attachmentId = crypto.randomUUID();
    const wrappedDekSeed = Buffer.alloc(192, 0x99).toString('base64');
    try {
      await db.execute(sql`
        INSERT INTO attachments
          (id, project_id, status, kind, label, filename, mime_type, size_bytes,
           ciphertext_size_bytes,
           original_key, thumb_key, has_thumbnail,
           wrapped_dek, wrapped_thumb_dek, wrapped_dek_version, created_by)
        VALUES (${attachmentId}, ${projectId}, 'ready', 'binary', 'angebot',
                'angebot-2026.pdf', 'application/pdf', 9876,
                9940,
                ${`attachments/${projectId}/${attachmentId}.orig`}, NULL, FALSE,
                ${wrappedDekSeed}, NULL, 1, NULL)
      `);
    } finally {
      await pool.end();
    }

    const before = await countAuditRows();

    const res = await authDelete(
      ownerToken,
      `/api/projects/${projectId}/attachments/${attachmentId}`,
    );
    expect(res.statusCode).toBeLessThan(300);

    const after = await countAuditRows();
    expect(after - before).toBe(1);

    const row = await fetchLatestAuditRow(attachmentId, 'attachment:hide');
    expect(row).not.toBeNull();
    expect(row!.entity_type).toBe('attachment');
    expect(row!.entity_id).toBe(attachmentId);
    expect(row!.action).toBe('attachment:hide');
    expect(row!.actor_kind).toBe('user');
    // Ancestor link (see `auditLog` in schema.ts).
    expect(row!.ancestor_entity_type).toBe('project');
    expect(row!.ancestor_entity_id).toBe(projectId);
    // AC-641: ancestor label snapshot equals
    // `projectAuditLabel(project)` so the dock and /audit Projekt column
    // render the project name without a JOIN. Regression-guard the change
    // under test (the hide leg was previously asserted only on type+id).
    const { number, title } = await projectNumberTitleById(ownerToken, projectId);
    expect(row!.ancestor_entity_label).toBe(`${number} ${title}`);

    const payload = row!.payload as { before?: Record<string, unknown> };
    expect(payload.before).toBeDefined();
    expect(payload.before!.projectId).toBe(projectId);
    expect(payload.before!.attachmentId).toBe(attachmentId);
    expect(payload.before!.label).toBe('angebot');
    expect(payload.before!.mimeType).toBe('application/pdf');
    expect(payload.before!.sizeBytes).toBe(9876);
  });

  it('AC-427: restore writes exactly one attachment:restore row, linked to the project', async () => {
    const attachmentId = await stageAndComplete(ownerToken, projectId, photoInitBody());
    const url = `/api/projects/${projectId}/attachments/${attachmentId}`;
    expect((await authDelete(ownerToken, url)).statusCode).toBe(204);
    const before = await countAuditRows();

    expect((await authPost(ownerToken, `${url}/restore`)).statusCode).toBe(200);

    expect((await countAuditRows()) - before).toBe(1);
    const { number, title } = await projectNumberTitleById(ownerToken, projectId);
    expect(await fetchLatestAuditRow(attachmentId, 'attachment:restore')).toMatchObject({
      entity_type: 'attachment',
      actor_kind: 'user',
      ancestor_entity_type: 'project',
      ancestor_entity_id: projectId,
      ancestor_entity_label: `${number} ${title}`,
    });
  });

  // -------------------------------------------------------------------
  // Snapshot survival — ancestor_entity_label is frozen at write time.
  //
  // The whole point of denormalizing the parent project's label onto
  // every audit row (data-model.md §5.10) is that the activity feed
  // stays readable AFTER the project is renamed or purged. This test
  // pins that guarantee: write an audit row, rename the project, fetch
  // the SAME audit row, assert the label still shows the original
  // value.
  // -------------------------------------------------------------------
  it('ancestor_entity_label is frozen at write time — a later project rename does not mutate prior audit rows', async () => {
    const { number: originalNumber, title: originalTitle } = await projectNumberTitleById(
      ownerToken,
      projectId,
    );
    const originalLabel = `${originalNumber} ${originalTitle}`;

    // 1) Write an audit row carrying the current label snapshot.
    const attachmentId = await stageAndComplete(
      ownerToken,
      projectId,
      photoInitBody({ fileName: 'snapshot-survival.jpg', label: 'foto' }),
    );
    const rowBeforeRename = await fetchLatestAuditRow(attachmentId, 'attachment:add');
    expect(rowBeforeRename).not.toBeNull();
    expect(rowBeforeRename!.ancestor_entity_label).toBe(originalLabel);

    // 2) Rename the project. Restore in `finally` so a later test that
    //    reads the live title isn't affected by a failure here.
    const renamedTitle = `${originalTitle} (renamed)`;
    try {
      const patchRes = await authPatch(ownerToken, `/api/projects/${projectId}`, {
        title: renamedTitle,
      });
      expect(patchRes.statusCode).toBe(200);

      // Sanity: the live row reflects the new title.
      const { title: liveTitleAfter } = await projectNumberTitleById(ownerToken, projectId);
      expect(liveTitleAfter).toBe(renamedTitle);

      // 3) The originally written audit row's ancestor label must
      //    still be the ORIGINAL value. A regression that resolved
      //    the label from a JOIN-at-read instead of the snapshot
      //    would surface the renamed title here.
      const rowAfterRename = await fetchLatestAuditRow(attachmentId, 'attachment:add');
      expect(rowAfterRename).not.toBeNull();
      expect(rowAfterRename!.ancestor_entity_label).toBe(originalLabel);
      expect(rowAfterRename!.ancestor_entity_label).not.toBe(`${originalNumber} ${renamedTitle}`);
    } finally {
      await authPatch(ownerToken, `/api/projects/${projectId}`, { title: originalTitle });
    }
  });
});

describe('Attachment audit entries and the wrapped keys', () => {
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    await startApp();
    ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
    projectId = await projectIdByNumber(ownerToken, `${year}-007`);
  });

  afterAll(async () => {
    await stopApp();
  });

  it('AC-240: no entry of an attachment carries a wrapped key — complete, hide, restore, purge', async () => {
    // A photo has both keys.
    const attachmentId = await stageAndComplete(ownerToken, projectId, photoInitBody());
    const url = `/api/projects/${projectId}/attachments/${attachmentId}`;
    const { db, pool } = createDatabase();
    try {
      const keys = (
        await db.execute(
          sql`SELECT wrapped_dek, wrapped_thumb_dek FROM attachments WHERE id = ${attachmentId}`,
        )
      ).rows[0] as { wrapped_dek: string; wrapped_thumb_dek: string };
      expect(keys.wrapped_dek.length).toBeGreaterThan(0);
      expect(keys.wrapped_thumb_dek.length).toBeGreaterThan(0);

      expect((await authDelete(ownerToken, url)).statusCode).toBe(204);
      expect((await authPost(ownerToken, `${url}/restore`)).statusCode).toBe(200);
      expect((await authDelete(ownerToken, url)).statusCode).toBe(204);
      await runAttachmentHiddenReaper({
        db,
        logger: { info: () => {}, error: () => {} },
        ttlMinutes: 1,
        now: new Date(Date.now() + 2 * 60_000),
      });

      const entries = (
        await db.execute(
          sql`SELECT action, payload FROM audit_log WHERE entity_id = ${attachmentId} ORDER BY created_at`,
        )
      ).rows as { action: string; payload: unknown }[];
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
        expect(json, action).not.toContain(keys.wrapped_dek);
        expect(json, action).not.toContain(keys.wrapped_thumb_dek);
      }
    } finally {
      await pool.end();
    }
  });
});
