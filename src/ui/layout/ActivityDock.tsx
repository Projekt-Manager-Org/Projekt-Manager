/**
 * App-shell activity dock (spec ui/index.md §8.1.2).
 *
 * A collapsible panel docked at the bottom of the authenticated layout,
 * directly above the Footer, surfacing the live activity feed so a
 * privileged user can leave it open (e.g. on the Kanban board) and watch
 * the business unfold in real time.
 *
 * - Permission gate: rendered ONLY for callers holding
 *   `audit:read` (owner / office under the default matrix). The gate runs
 *   before any render so worker / bookkeeper get `null` — the container is
 *   absent from the DOM, not merely hidden. Defense in depth on top of the
 *   server's 403 on the read endpoint.
 *
 * - Collapsed at first. The dock is mounted in the app SHELL (App.tsx, a
 *   sibling of the routed `<main>`), so a view switch does not remount it
 *   and `expanded` survives navigation; a page reload resets it.
 *
 * - Every entry the caller may read (AC-863), not only their notifications.
 *
 * - One line per entry (see `ActivityFeedRowCompact`), without the detail
 *   drawer — the payload view lives on the Aktivität page.
 *
 * - Global `Alt+A` shortcut (AC-640), named in the header.
 *
 * - Absent on the Aktivität view, which lists the same entries; the
 *   shortcut is off there too.
 *
 * - Desktop-only: hidden on phones by the CSS module at `max-width: 768px`,
 *   as the Footer is.
 *
 * - Live update (AC-833): handled entirely by the embedded ActivityFeed,
 *   which already subscribes to the `audit_changed` SSE event and refetches.
 */

import { useCallback, useState } from 'react';
import { usePermission } from '@/hooks/usePermission';
import { useGlobalShortcut } from '@/hooks/useGlobalShortcut';
import { useUIStore } from '@/state/uiStore';
import { STRINGS } from '@/config/strings';
import type { RouteView } from '@/config/routes';
import type { AuditListParams } from '@/domain/audit';
import { ActivityFeed } from '@/ui/audit/ActivityFeed';
import styles from './ActivityDock.module.css';

/**
 * No filter: every entry the caller may read (AC-863).
 *
 * Module-level constant so the reference is stable across renders —
 * ActivityFeed keys its refetch effect off `filterKey`, not off the
 * filters object identity.
 */
const DOCK_FILTERS: AuditListParams = {};

/**
 * Stable filter key — the dock's filter never changes, so a constant
 * key is correct.
 */
const DOCK_FILTER_KEY = 'activity-dock';

/**
 * The view key of Verwaltung → Aktivität, where the dock is absent. Typed
 * against `RouteView` so a rename of the key in `config/routes.ts` fails
 * the build here instead of silently desyncing.
 */
const AUDIT_VIEW_KEY: RouteView = 'aktivitaet';

export function ActivityDock() {
  const canReadAudit = usePermission('audit:read');
  const activeView = useUIStore((s) => s.activeView);
  const [expanded, setExpanded] = useState(false);

  const toggle = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  // AC-640: install the global `Alt+A` shortcut for `audit:read`
  // holders, except where the dock is absent.
  const shortcutDisabled = !canReadAudit || activeView === AUDIT_VIEW_KEY;
  useGlobalShortcut({ key: 'a', alt: true }, toggle, { disabled: shortcutDisabled });

  // Callers without `audit:read` never get the dock in the DOM.
  if (!canReadAudit) return null;

  if (activeView === AUDIT_VIEW_KEY) return null;

  const toggleLabel = expanded
    ? STRINGS.layout.activityDockCollapse
    : STRINGS.layout.activityDockExpand;

  return (
    <aside
      className={styles.dock}
      data-testid="activity-dock"
      aria-label={STRINGS.layout.activityDockTitle}
    >
      <button
        type="button"
        className={styles.toggle}
        data-testid="activity-dock-toggle"
        aria-expanded={expanded}
        aria-label={toggleLabel}
        onClick={toggle}
      >
        <span className={styles.title}>
          {STRINGS.layout.activityDockTitle}{' '}
          <span className={styles.shortcutHint}>{STRINGS.layout.activityDockShortcutHint}</span>
        </span>
        <span className={styles.chevron} aria-hidden="true">
          {expanded ? '▾' : '▴'}
        </span>
      </button>

      {/* The panel element is always present so its test-id is a stable
          target; CSS collapses it when not expanded. The feed is mounted only while
          expanded so the first `/api/audit` fetch fires on expand. */}
      <div
        className={expanded ? styles.panel : styles.panelCollapsed}
        data-testid="activity-dock-panel"
      >
        {expanded && (
          <ActivityFeed
            filters={DOCK_FILTERS}
            filterKey={DOCK_FILTER_KEY}
            testId="activity-dock-feed"
            layout="compact"
            inline
          />
        )}
      </div>
    </aside>
  );
}
