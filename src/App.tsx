import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { Routes, Route, Navigate, useInRouterContext, useLocation } from 'react-router';
import { useAuthStore } from '@/state/authStore';
import { useActiveProjects, useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { subscribeProjectStoresToSse } from '@/state/projectSseSubscription';
import { subscribeUnreadStoreToSse } from '@/state/unreadSseSubscription';
import { subscribeInvoiceStoreToSse } from '@/state/invoiceSseSubscription';
import { subscribeAttachmentStoreToSse } from '@/state/attachmentSseSubscription';
import { subscribeMessageStoreToSse } from '@/state/messageSseSubscription';
import { viewFromPath } from '@/hooks/useRouterNav';
import { ROUTES, isNavRoute, routeByPath, landingPathForUser } from '@/config/routes';
import { Header } from '@/ui/layout/Header';
import { UploadBar } from '@/ui/layout/UploadBar';
import { ConnectionNotice } from '@/ui/layout/ConnectionNotice';
import { Footer } from '@/ui/layout/Footer';
import { ActivityDock } from '@/ui/layout/ActivityDock';
import { MobileTabBar } from '@/ui/layout/MobileTabBar';
import { MyProjectsView } from '@/ui/myprojects/MyProjectsView';
import { KanbanBoard } from '@/ui/kanban/KanbanBoard';
import { CalendarView } from '@/ui/calendar/CalendarView';
import { CustomerManagement } from '@/ui/management/CustomerManagement';
import { ProjectManagement } from '@/ui/management/ProjectManagement';
import { UserManagement } from '@/ui/management/UserManagement';
import { DatenView } from '@/ui/management/DatenView';
import { AuditManagement } from '@/ui/audit/AuditManagement';
import { NotificationRulesManagement } from '@/ui/management/NotificationRulesManagement';
import { ProjectDetailPanel } from '@/ui/detail/ProjectDetailPanel';
import { ProjectDetailPage } from '@/ui/detail/ProjectDetailPage';
import { InvoiceListView } from '@/ui/invoices/InvoiceListView';
import { InvoiceDetailView } from '@/ui/invoices/InvoiceDetailView';
import { LoginForm } from '@/ui/auth/LoginForm';
import { ConfirmDialog } from '@/ui/common/ConfirmDialog';
import { ToastContainer } from '@/ui/common/ToastContainer';
import { NotPermittedView } from '@/ui/common/NotPermittedView';
import { ServerUnreachablePage } from '@/ui/common/ServerUnreachablePage';
import type { ViewMode } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import styles from './App.module.css';

/**
 * Sync URL → Zustand store. Components that read `activeView` from the store
 * (e.g. Header highlight) stay in sync with the URL.
 * Only runs when a router context is present (skipped in tests).
 */
function useUrlToStoreSync() {
  const location = useLocation();
  const setView = useUIStore((s) => s.setView);

  useEffect(() => {
    const view = viewFromPath(location.pathname);
    if (useUIStore.getState().activeView !== view) {
      setView(view);
    }
  }, [location.pathname, setView]);
}

/** Wrapper that calls useUrlToStoreSync only when inside a router context. */
function UrlStoreSync() {
  useUrlToStoreSync();
  return null;
}

/**
 * Route guard driven by the central route table (`src/config/routes.ts`).
 *
 * A caller who cannot access the path sees the not-permitted surface;
 * the URL stays (ui/index.md §8.7.1).
 * Unauthenticated callers still hit the login screen via the outer
 * `authUser` branch in `App`, so this guard only runs for authenticated
 * users.
 *
 * The current path is read from `useLocation()` rather than passed in as
 * a prop so the guard has a single source of truth for its identity and
 * is future-proof against parametrized routes (the prop-based form was
 * forced to duplicate the path at each mount site).
 *
 * Also titles the page (ui/index.md §8.1.2). A record's page sets its own title once the
 * record is loaded; without one, the title in `index.html` applies.
 */
function ProtectedRoute({ element }: { element: ReactElement }) {
  const authUser = useAuthStore((s) => s.authUser);
  const location = useLocation();
  const route = routeByPath(location.pathname);
  // Unknown paths should never reach here (we only mount known paths),
  // but if they did, treat as not-permitted rather than rendering
  // nothing — a reviewable signal beats a silent blank.
  if (!route || !authUser || !route.canAccess(authUser)) {
    return <NotPermittedView />;
  }
  return (
    <>
      {isNavRoute(route) && <title>{route.label}</title>}
      {element}
    </>
  );
}

/**
 * Fallback used by the catch-all route ("*") and the root ("/") — sends
 * the authenticated user to their landing view. Unauthenticated callers
 * never reach here because the outer branch in `App` renders the login
 * screen before the `<Routes>` tree is instantiated.
 *
 * Defensive: if the auth store clears mid-render, return `null` instead
 * of navigating. The outer `if (authUser)` branch in `App` re-renders
 * on the cleared store and swaps to the login screen — navigating to
 * `/` or `*` here would re-enter `LandingRedirect` via the catch-all
 * and could loop before the outer branch catches up (no frontend
 * `/login` route exists today; the login form is rendered as a fallback
 * when `authUser` is null, not as a route).
 */
function LandingRedirect() {
  const authUser = useAuthStore((s) => s.authUser);
  if (!authUser) return null;
  return <Navigate to={landingPathForUser(authUser)} replace />;
}

const VIEW_ELEMENTS: Record<ViewMode, ReactElement> = {
  meineProjekte: <MyProjectsView />,
  kanban: <KanbanBoard />,
  kalender: <CalendarView />,
  kunden: <CustomerManagement />,
  projekte: <ProjectManagement />,
  rechnungen: <InvoiceListView />,
  rechnungDetail: <InvoiceDetailView />,
  benutzer: <UserManagement />,
  daten: <DatenView />,
  aktivitaet: <AuditManagement />,
  benachrichtigungen: <NotificationRulesManagement />,
  projektDetail: <ProjectDetailPage />,
};

export function App() {
  const hasRouter = useInRouterContext();
  const activeView = useUIStore((s) => s.activeView);
  const selectedProjectId = useUIStore((s) => s.selectedProjectId);
  const selectProject = useUIStore((s) => s.selectProject);
  const authUser = useAuthStore((s) => s.authUser);
  const userId = authUser?.id;
  const sessionChecked = useAuthStore((s) => s.sessionChecked);
  const serverUnreachable = useAuthStore((s) => s.serverUnreachable);
  const mutationError = useProjectStore((s) => s.mutationError);
  const clearMutationError = useProjectStore((s) => s.clearMutationError);
  const projects = useActiveProjects();

  const selectedProject = selectedProjectId
    ? (projects.find((p) => p.id === selectedProjectId) ?? null)
    : null;
  const sessionCheckFired = useRef(false);

  useEffect(() => {
    if (!authUser && !sessionCheckFired.current) {
      sessionCheckFired.current = true;
      void useAuthStore.getState().checkSession();
    }
  }, [authUser]);

  // Cross-cutting `project_changed` SSE subscription (ADR-0025, AC-833).
  // Auth-gated: opening `/api/events` before the session cookie is set
  // yields 401, and the client's recovery would read that as an expired
  // session. The cleanup runs on logout (userId → undefined) so the
  // server-side connection is released promptly instead of waiting for
  // the heartbeat re-validation tick. Keyed by the user, not the object a
  // session check replaces: resubscribing would lose a reconnect's refetch.
  useEffect(() => {
    if (!userId) return;
    return subscribeProjectStoresToSse();
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    return subscribeInvoiceStoreToSse();
  }, [userId]);

  // Cross-cutting `attachment_changed` SSE subscription (ADR-0025, AC-833).
  // Same auth-gated lifecycle as the project / invoice subscriptions
  // above — refreshes the per-project attachment caches so an always-open
  // gallery / Papierkorb reflects another user's add / hide / restore /
  // purge (#237).
  useEffect(() => {
    if (!userId) return;
    return subscribeAttachmentStoreToSse();
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    return subscribeMessageStoreToSse();
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    return subscribeUnreadStoreToSse();
  }, [userId]);

  if (authUser) {
    // View content — either router-managed or store-managed.
    // Router path: every known route goes through `ProtectedRoute`, which
    // renders `NotPermittedView` when the caller cannot access the path.
    // The `/` and `*` fallbacks route to the user's landing
    // view (ui/index.md §8.7.1) via the central route table — never hardcoded.
    // Store-only fallback is used by tests rendering <App /> without a
    // router; it mirrors the same gate by consulting the table directly.
    const storeRoute = ROUTES.find((r) => r.view === activeView);
    const viewContent = hasRouter ? (
      <Routes>
        {ROUTES.map((r) => (
          <Route
            key={r.view}
            path={r.path}
            element={<ProtectedRoute element={VIEW_ELEMENTS[r.view]} />}
          />
        ))}
        <Route path="/" element={<LandingRedirect />} />
        <Route path="*" element={<LandingRedirect />} />
      </Routes>
    ) : storeRoute && storeRoute.canAccess(authUser) ? (
      VIEW_ELEMENTS[storeRoute.view]
    ) : (
      <NotPermittedView />
    );

    // The key drops all view state, typed text included, when another user's
    // session takes over (AC-885).
    return (
      <div key={userId} className={styles.app}>
        {hasRouter && <UrlStoreSync />}
        <Header />
        <UploadBar />
        <ConnectionNotice />
        <main className={styles.main}>
          {mutationError && (
            <div className={styles.mutationError} role="alert" data-testid="mutation-error-banner">
              <span>{mutationError}</span>
              <button
                className={styles.mutationErrorDismiss}
                onClick={clearMutationError}
                aria-label={STRINGS.ui.closeError}
              >
                &#x2715;
              </button>
            </div>
          )}
          {viewContent}
        </main>
        {/* App-shell activity dock. Mounted as a shell
            sibling — not inside the routed `<main>` — so a view switch
            does not remount it and its collapse state persists across
            navigation. Gated to `audit:read` holders internally. */}
        <ActivityDock />
        <Footer />
        <MobileTabBar />
        {selectedProject && (
          <ProjectDetailPanel project={selectedProject} onClose={() => selectProject(null)} />
        )}
        <ConfirmDialog />
        <ToastContainer />
      </div>
    );
  }

  if (serverUnreachable) {
    return <ServerUnreachablePage />;
  }

  if (!sessionChecked) {
    return <div className={styles.loading}>{STRINGS.ui.loading}</div>;
  }

  return <LoginForm />;
}
