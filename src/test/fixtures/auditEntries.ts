/** Audit entries, and a stand-in for `GET /api/audit`, for the component tests. */
import type { ApiResult } from '@/api/client';
import type { AuditEntry, AuditListParams, AuditListResponse } from '@/domain/audit';

export function auditEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 'audit-1',
    createdAt: '2026-05-28T12:30:00Z',
    actorId: 'u-1',
    actorKind: 'user',
    actorReason: null,
    actorDisplayName: 'Ola Owner',
    entityType: 'project',
    entityId: 'p-1',
    entityLabel: '2026-001 Vorgang',
    ancestorEntityLabel: '2026-001 Vorgang',
    action: 'create',
    payload: null,
    correlationId: null,
    ...overrides,
  };
}

/** `count` entries `Kunde 0`, `Kunde 1`, …, newest first. */
export function auditEntries(count: number): AuditEntry[] {
  return Array.from({ length: count }, (_, n) =>
    auditEntry({
      id: `e-${n}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) - n * 1000).toISOString(),
      entityType: 'customer',
      entityId: `c-${n}`,
      entityLabel: `Kunde ${n}`,
      ancestorEntityLabel: null,
    }),
  );
}

/** Answers one list request over `entries`: the page asked for, and the total. */
export function auditPage(
  entries: AuditEntry[],
  { offset = 0, limit = entries.length }: AuditListParams = {},
): ApiResult<AuditListResponse> {
  return {
    ok: true,
    data: { data: entries.slice(offset, offset + limit), total: entries.length },
  };
}
