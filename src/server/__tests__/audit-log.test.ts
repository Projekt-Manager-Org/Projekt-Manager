/**
 * System entries, and what a failed notification leaves behind
 * (verification.md §15.23).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  authPatch,
  createTestUserSession,
  getDb,
  login,
  startApp,
  stopApp,
} from '../../test/api-helpers.js';
import { createProject, seedUserIds, succeeded } from '../../test/fixtures/notificationEvents.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { bootstrapAdminIfEmpty } from '../bootstrap.js';
import { withAuditLogRemoval } from '../db/auditLogRemoval.js';
import { auditLog, projects } from '../db/schema.js';
import { onAuditCommitted, setOperationalLogger } from '../services/audit-publisher.js';

let owner: string;

beforeAll(async () => {
  await startApp();
  owner = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
});

afterAll(stopApp);

describe('AC-183: a failed notification', () => {
  it('leaves the change and its entries, is logged for each, and does not stop the next', async () => {
    const ids = await seedUserIds();
    const { id } = await createProject(owner, 'anfrage');
    const error = vi.fn();
    setOperationalLogger({ error });
    const next = vi.fn();
    const unsubscribe = [
      onAuditCommitted(() => {
        throw new Error('push service down');
      }),
      onAuditCommitted(next),
    ];
    try {
      const body = { title: 'Keller', assignedWorkerIds: [ids.worker1, ids.worker2] };
      succeeded(await authPatch(owner, `/api/projects/${id}`, body));
    } finally {
      unsubscribe.forEach((stop) => stop());
    }

    const [project] = await getDb().select().from(projects).where(eq(projects.id, id));
    expect(project!.title).toBe('Keller');
    const entries = await getDb().select().from(auditLog).where(eq(auditLog.entityId, id));
    const changed = entries.filter((e) => !(e.entityType === 'project' && e.action === 'create'));
    expect(changed).toHaveLength(3);
    const lines = error.mock.calls
      .map(([line]) => line as Record<string, unknown>)
      .filter((line) => line.event === 'audit-publisher-handler-error');
    expect(lines.map((line) => line.audit_entry_id).sort()).toEqual(
      changed.map((e) => e.id).sort(),
    );
    for (const line of lines) expect(line.error_message).toContain('push service down');
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('AC-624: an entry of the system names its reason', () => {
  it.each([
    ['none', null],
    ['an empty one', ''],
  ])('the database refuses %s', async (_, reason) => {
    const { userId } = await createTestUserSession({ roles: ['worker'] });
    const insert = getDb().execute(sql`
      INSERT INTO audit_log (actor_kind, actor_reason, entity_type, entity_id, action, payload)
      VALUES ('system', ${reason}, 'user', ${userId}, 'create', '{}'::jsonb)`);
    // 23514: check_violation
    await expect(insert).rejects.toMatchObject({ cause: { code: '23514' } });
  });

  // Last: it empties the database.
  it('the first user, created at startup', async () => {
    const db = getDb();
    await withAuditLogRemoval(db, (tx) =>
      tx.execute(sql`TRUNCATE TABLE audit_log, sessions, projects, users CASCADE`),
    );
    const admin = { username: 'admin', password: 'SecurePass2026!', displayName: 'Admin' };
    await bootstrapAdminIfEmpty(db, admin, { warn: vi.fn(), error: vi.fn() });

    expect(await db.select().from(auditLog)).toMatchObject([
      {
        entityType: 'user',
        action: 'create',
        actorKind: 'system',
        actorId: null,
        actorReason: expect.stringMatching(/bootstrap/) as unknown,
      },
    ]);
  });
});
