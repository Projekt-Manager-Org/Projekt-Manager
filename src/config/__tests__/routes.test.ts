/**
 * Unit coverage for the central route table.
 *
 * Pins the per-role nav matrix in `docs/spec/ui/index.md §8.7.1` (AC-75) at
 * the table level — if a predicate drifts from the spec, this test
 * fires before the UI/guard ever sees the bad value. That the header shows
 * it: `Header.test.tsx`.
 *
 * Where a user lands after signing in (AC-566): `signedOut.test.tsx`; here only
 * the documented order and the fallback of a user without a known role.
 */
import { describe, it, expect } from 'vitest';
import {
  LANDING_ORDER,
  ROUTES,
  landingPathForUser,
  routeByPath,
  routeByView,
  viewFromPath,
  pathFromView,
  visibleRoutesForUser,
  type RouteAccess,
  type RouteCaller,
  type RouteEntry,
} from '@/config/routes';
import { ROLE_KEYS } from '@/config/roleKeys';
import { readCheckedBlock, tableRows } from '@/test/checkedBlock';

type RoleName = 'owner' | 'office' | 'worker' | 'bookkeeper';

const caller = (role: RoleName): RouteCaller => ({ roles: [role] });

/**
 * Hand-written pins for the parametrized entries — deep-link targets,
 * which §8.7.1 omits, so its check (below) does not cover them. Every nav
 * entry is pinned by §8.7.1 itself.
 *
 * Every column is pinned, `access` included: the rule, not only the role
 * set it resolves to today. `roles` is that rule resolved against the
 * production role set; neither entry is a landing view. Gating per
 * project-detail.md §8.15 and invoices.md §8.16.3.
 */
const DEEP_LINKS: readonly {
  readonly view: string;
  readonly path: string;
  readonly label: string;
  readonly access: RouteAccess;
  readonly roles: readonly RoleName[];
}[] = [
  {
    view: 'rechnungDetail',
    path: '/rechnungen/:id',
    label: 'Rechnungen',
    access: { kind: 'permission', permission: 'invoice:read' },
    roles: ['owner', 'office', 'bookkeeper'],
  },
  {
    view: 'projektDetail',
    path: '/projects/:id',
    label: 'Projekte',
    access: { kind: 'permission', permission: 'project:read' },
    roles: ['owner', 'office', 'worker', 'bookkeeper'],
  },
];

const ROLE_NAMES: readonly RoleName[] = ['owner', 'office', 'worker', 'bookkeeper'];

const NAV_DOC = 'docs/spec/ui/index.md';

/** The production roles a per-role predicate admits, as a §8.7.1 cell. */
const roleCell = (admits: (caller: RouteCaller) => boolean): string =>
  ROLE_KEYS.filter((role) => admits({ roles: [role] })).join(', ') || '—';

/** A route as §8.7.1 publishes it: the rule, then what it resolves to. */
const publishedRow = (entry: RouteEntry): string[] => [
  `\`${entry.path}\``,
  `"${entry.label}"`,
  entry.access.kind === 'role'
    ? `Role: ${entry.access.roles.join(', ')}`
    : `\`${entry.access.permission}\``,
  roleCell(entry.canAccess),
  roleCell(entry.isDefaultFor),
];

describe('ROUTES — published nav matrix', () => {
  it('AC-75: ui/index.md §8.7.1 publishes exactly the nav entries of ROUTES', () => {
    const published = tableRows(readCheckedBlock(NAV_DOC, 'nav-matrix'));
    // Parametrized paths are deep-link targets, not nav entries — the
    // same `/:` filter `visibleRoutesForUser` applies.
    const expected = ROUTES.filter((r) => !r.path.includes('/:')).map(publishedRow);
    expect(published).toEqual(expected);
  });

  it('ui/index.md §8.7.1 publishes exactly LANDING_ORDER', () => {
    const block = readCheckedBlock(NAV_DOC, 'nav-matrix');
    // `owner / office → \`/kanban\`` — the table carries no arrows, so
    // every match belongs to the first-match order below it.
    const published = [...block.matchAll(/(\w+(?: \/ \w+)*) → `([^`]+)`/g)].map(
      ([, roles, path]) => ({ roles: roles.split(' / '), path }),
    );
    expect(published).toEqual(
      LANDING_ORDER.map((entry) => ({ roles: [...entry.roles], path: pathFromView(entry.view) })),
    );
  });
});

describe('ROUTES — deep-link entries', () => {
  it('has exactly the pinned deep links, in table order', () => {
    expect(ROUTES.filter((r) => r.path.includes('/:')).map((r) => r.view)).toEqual(
      DEEP_LINKS.map((r) => r.view),
    );
  });

  for (const row of DEEP_LINKS) {
    it(`'${row.view}' has the pinned path, label and access rule`, () => {
      const entry = ROUTES.find((r) => r.view === row.view);
      expect(entry, `no route entry for '${row.view}'`).toBeDefined();
      expect(entry?.path).toBe(row.path);
      expect(entry?.label).toBe(row.label);
      // The rule itself, not the role set it happens to resolve to today.
      expect(entry?.access).toEqual(row.access);
    });

    it(`'${row.view}' resolves to the pinned roles and is no landing`, () => {
      const entry = ROUTES.find((r) => r.view === row.view);
      const granted = ROLE_NAMES.filter((role) => entry?.canAccess(caller(role)));
      const lands = ROLE_NAMES.filter((role) => entry?.isDefaultFor(caller(role)));
      expect(granted).toEqual(row.roles);
      expect(lands).toEqual([]);
    });
  }
});

describe('ROUTES — landing (ui/index.md §8.7.1)', () => {
  it('a caller with no recognized roles still lands somewhere safe', () => {
    // Production defensively falls back to the first accessible route
    // rather than crashing. An unknown-role caller has no access, so
    // the fallback path is '/kanban' (the last-resort default).
    const unknown: RouteCaller = { roles: ['someNewRole'] };
    expect(landingPathForUser(unknown)).toBe('/kanban');
  });

  it('caller with empty roles sees no nav and lands on fallback', () => {
    // Empty-role caller is another flavour of "no access anywhere" —
    // pin both observables so a regression on either surfaces here.
    // Fallback is '/kanban'; the route guard then renders
    // `NotPermittedView` because the caller cannot access it.
    const caller: RouteCaller = { roles: [] };
    expect(visibleRoutesForUser(caller)).toEqual([]);
    expect(landingPathForUser(caller)).toBe('/kanban');
  });
});

describe('ROUTES — path/view helpers', () => {
  it('routeByPath returns the matching entry', () => {
    expect(routeByPath('/kanban')?.view).toBe('kanban');
    expect(routeByPath('/daten')?.view).toBe('daten');
    expect(routeByPath('/nowhere')).toBeUndefined();
  });

  it('routeByPath resolves parametrized paths by pattern', () => {
    expect(routeByPath('/projects/abc123')?.view).toBe('projektDetail');
    // Per-invoice viewer (ui/invoices.md §8.16.3) — same parametrized
    // shape, gated on invoice:read alongside the list view.
    expect(routeByPath('/rechnungen/abc123')?.view).toBe('rechnungDetail');
  });

  it('routeByView throws for an unknown view', () => {
    // Today this is compile-time impossible; the assertion guards a
    // future union drift between `RouteView` and the table.
    // @ts-expect-error — deliberate violation for the guard path.
    expect(() => routeByView('ghost')).toThrow();
  });

  it('viewFromPath round-trips with pathFromView', () => {
    for (const r of ROUTES) {
      expect(viewFromPath(r.path)).toBe(r.view);
      expect(pathFromView(r.view)).toBe(r.path);
    }
  });

  it('viewFromPath falls back to kanban for unknown paths', () => {
    expect(viewFromPath('/totally/fake')).toBe('kanban');
  });
});
