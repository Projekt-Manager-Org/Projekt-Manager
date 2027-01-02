export type Permission =
  | 'project:read'
  | 'project:create'
  | 'project:update'
  | 'project:delete'
  | 'project:purge'
  | 'project:transition'
  | 'project:dates'
  | 'customer:read'
  | 'customer:write'
  | 'customer:delete'
  | 'user:read'
  | 'user:manage'
  | 'user:delete'
  | 'data:export'
  | 'audit:read'
  | 'backup:read'
  | 'notifications:manage'
  | 'attachment:read'
  | 'attachment:write'
  | 'attachment:hide'
  | 'attachment:trash'
  | 'invoice:read'
  | 'invoice:write'
  | 'message:write'
  | 'auth:change-password';

export type Role = 'owner' | 'office' | 'worker' | 'bookkeeper';

/**
 * Single-source classification of every `Role`. A new `Role`
 * variant forces an update to this map — otherwise `tsc` errors with a
 * missing key — mirroring `ROLE_CLASSIFICATION` in
 * `src/server/repositories/scope.ts`. `ROLE_KEYS` (src/config/roleKeys.ts)
 * derives its production-role set from this map rather than hand-listing
 * roles, and the published permission matrix (docs/spec/api.md §14.3) is
 * checked against that set.
 *
 * Rule: ARCHITECTURE.md § Design Decisions (documentation drift guards).
 */
export const IS_TEST_ONLY_ROLE: Record<Role, boolean> = {
  owner: false,
  office: false,
  worker: false,
  bookkeeper: false,
};

// data:export gates the unified business-data export (api.md §14.3).
//
// audit:read gates the audit surface (verification.md §15.23). Owner and office
// hold it; worker and bookkeeper do not. The destructive-action predicate
// in scope.ts narrows office-visible rows further (purges, user deletes,
// roles mutations are owner-only). The reachability predicate for workers
// was dropped when workers lost audit:read — the audit surface is
// administrative, not worker-facing, and a scoped-worker view never got
// meaningful daily use.
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: [
    'project:read',
    'project:create',
    'project:update',
    'project:delete',
    'project:purge',
    'project:transition',
    'project:dates',
    'customer:read',
    'customer:write',
    'customer:delete',
    'user:read',
    'user:manage',
    'user:delete',
    'data:export',
    'audit:read',
    // backup:read gates the backup badge and the status behind it
    // (AC-612, AC-614). Owner + office: a problem must not wait for the
    // owner's return.
    'backup:read',
    // notifications:manage aligns with user:manage as an admin-only gate
    // (ADR-0023). Rule edits change who-sees-what platform-
    // wide, so the least-privilege baseline is owner only.
    'notifications:manage',
    'attachment:read',
    'attachment:write',
    'attachment:hide',
    // attachment:trash gates the Papierkorb (list hidden + restore).
    // Owner + office only — workers can hide their own uploads inside
    // the AC-411 grace window but do not browse or restore the trash.
    // Bookkeepers are read-only on attachments.
    'attachment:trash',
    // invoice:read / invoice:write — ADR-0026. Owner + office hold
    // write; owner / office / bookkeeper hold read. Worker holds
    // neither; AC-576 refuses it. The repository-predicate scope
    // (ADR-0019) returns the empty set for invoices on the worker role
    // as a backstop.
    'invoice:read',
    'invoice:write',
    'auth:change-password',
    'message:write',
  ],
  office: [
    'project:read',
    'project:create',
    'project:update',
    'project:delete',
    'project:transition',
    'project:dates',
    'customer:read',
    'customer:write',
    'user:read',
    'data:export',
    'audit:read',
    'backup:read',
    'attachment:read',
    'attachment:write',
    'attachment:hide',
    'attachment:trash',
    'invoice:read',
    'invoice:write',
    'auth:change-password',
    'message:write',
  ],
  worker: [
    'project:read',
    'customer:read',
    'attachment:read',
    'attachment:write',
    'attachment:hide',
    'auth:change-password',
    'message:write',
  ],
  bookkeeper: [
    'project:read',
    'customer:read',
    'attachment:read',
    'invoice:read',
    'auth:change-password',
    'message:write',
  ],
};

export function hasPermission(roles: string[], permission: Permission): boolean {
  return roles.some((role) => ROLE_PERMISSIONS[role as Role]?.includes(permission) ?? false);
}
