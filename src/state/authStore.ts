/**
 * Authentication state — login, logout, session management.
 *
 * Separated from project and UI state so auth concerns don't
 * pollute other stores, and so the login flow can be tested independently.
 */

import { create, type StoreApi } from 'zustand';
import { authApi, type AuthUser } from '@/api/client';
import { STRINGS } from '@/config/strings';
import { THEME_PREFERENCE_KEY, type ThemePreference } from '@/config/themeStorage';
import { applyThemePreference } from '@/styles/themeRuntime';
import { dropSubscriptionNotRegisteredForUser, getCurrentSubscription } from '@/pwa/pushClient';
import type { BackupStatus } from '@/domain/backupBadge';
import { dropPendingAnswers } from './answerOrder';
import { useAttachmentStore } from './attachmentStore';
import { useCompanyProfileStore } from './companyProfileStore';
import { useConfirmStore } from './confirmStore';
import { useConnectionStore } from './connectionStore';
import { useCustomerStore } from './customerStore';
import { useExportJobStore } from './exportJobStore';
import { useInvoiceDetailStore } from './invoiceDetailStore';
import { useInvoiceListStore } from './invoiceListStore';
import { useInvoiceStore } from './invoiceStore';
import { useMessageStore } from './messageStore';
import { useNotificationRuleStore } from './notificationRuleStore';
import { useProjectManagementStore } from './projectManagementStore';
import { useProjectStore } from './projectStore';
import { useStorageUsageStore } from './storageUsageStore';
import { useToastStore } from './toastStore';
import { useUnfinishedUploadStore } from './unfinishedUploadStore';
import { useUnreadStore } from './unreadStore';
import { useUIStore } from './uiStore';
import { useUserStore } from './userStore';

/**
 * What a session check found: `confirmed`, the session of the user shown;
 * `changed`, another user's or none, which the app shows by now; `no-answer`,
 * the server said nothing about the session.
 */
export type SessionCheck = 'confirmed' | 'changed' | 'no-answer';

interface AuthState {
  authUser: AuthUser | null;
  authError: string | null;
  sessionChecked: boolean;
  /** The session check while loading got no answer (AC-884). */
  serverUnreachable: boolean;
  /**
   * Backup-freshness status attached to the authenticated session. The
   * server only includes this for callers with role `owner`
   * (verification.md AC-614). `undefined` means either "not an owner"
   * or "status unknown" (the last session check failed); the badge
   * component treats the latter as the "Status unbekannt" branch and
   * non-owner UI never reads this field.
   */
  backupStatus: BackupStatus | undefined;

  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  checkSession: () => Promise<SessionCheck>;
  handleSessionExpired: () => void;
  updateThemePreference: (value: ThemePreference) => Promise<void>;
  updatePushMuted: (value: boolean) => Promise<void>;
}

/**
 * Normalize a server-returned user profile so optional fields the
 * client relies on always carry a defined value.
 *
 * The login endpoint historically did not include
 * `pushMuted` in its response — only `/api/auth/me` and PATCH /me did.
 * The data-model default for a fresh user is `false`
 * (data-model.md §5.3), so a missing value maps to `false` here. This
 * is a client-side safety net; the authoritative value still arrives
 * via the next `/api/auth/me` hydration and wins on reconciliation.
 */
function normalizeAuthUser(user: AuthUser): AuthUser {
  return {
    ...user,
    pushMuted: typeof user.pushMuted === 'boolean' ? user.pushMuted : false,
  };
}

/**
 * Write the theme preference to localStorage. Extracted so the optimistic
 * update and the revert path stay symmetric — both need to tolerate the
 * occasional localStorage throw (private-browsing, sandboxed contexts).
 */
function writeCachedPreference(value: ThemePreference | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (value === null) {
      window.localStorage.removeItem(THEME_PREFERENCE_KEY);
    } else {
      window.localStorage.setItem(THEME_PREFERENCE_KEY, value);
    }
  } catch {
    // Swallow — the in-memory state still reflects the user's choice; a
    // cache failure only costs a flash on next reload.
  }
}

function readCachedPreference(): ThemePreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(THEME_PREFERENCE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Same rationale as above.
  }
  return null;
}

/** Puts a store back to the state it was created with. */
function resetStore<T>(store: StoreApi<T>): void {
  store.setState(store.getInitialState(), true);
}

/**
 * Leave nothing of the signed-out user in memory for the next one on the
 * same tab: loaded data, and the view state (filters, sort, search) the
 * stores hold. Runs on logout, on session expiry and when the browser holds
 * another user's session.
 *
 * Audit state needs no reset: `createAuditStore()` makes one store per
 * component, which goes with it.
 */
function clearDownstreamState(): void {
  dropPendingAnswers();
  // Before the reset, which drops the rows the uploads are cancelled by.
  const uploads = useAttachmentStore.getState();
  for (const clientId of Object.keys(uploads.pendingUploads)) uploads.cancelUpload(clientId);
  // An open confirmation would otherwise reappear for the next user.
  useConfirmStore.getState().resolve(false);

  resetStore(useAttachmentStore);
  resetStore(useCompanyProfileStore);
  resetStore(useConnectionStore);
  resetStore(useCustomerStore);
  resetStore(useInvoiceDetailStore);
  resetStore(useInvoiceListStore);
  resetStore(useInvoiceStore);
  resetStore(useMessageStore);
  resetStore(useNotificationRuleStore);
  resetStore(useProjectManagementStore);
  resetStore(useProjectStore);
  resetStore(useStorageUsageStore);
  resetStore(useToastStore);
  resetStore(useUIStore);
  resetStore(useUnfinishedUploadStore);
  resetStore(useUnreadStore);
  resetStore(useUserStore);
  // Their own resets also discard a refetch still in flight.
  useExportJobStore.getState().reset();
}

export const useAuthStore = create<AuthState>((set, get) => ({
  authUser: null,
  authError: null,
  sessionChecked: false,
  serverUnreachable: false,
  backupStatus: undefined,

  login: async (username: string, password: string) => {
    set({ authError: null });

    const result = await authApi.login(username, password);

    if (!result.ok) {
      set({ authError: result.error.message || STRINGS.auth.loginFailed });
      return;
    }

    // AC-120: after the authenticated session is established, the
    // client replaces the local cache with the server value and re-applies
    // the theme. Login is one of the two session-establishment paths
    // (checkSession is the other) so the same hydration rule applies.
    writeCachedPreference(result.data.user.themePreference);
    applyThemePreference(result.data.user.themePreference);

    // Before the user is shown, so the push controls read the reconciled
    // subscription (AC-679). A failure never blocks signing in.
    await dropSubscriptionNotRegisteredForUser().catch(() => undefined);

    set({
      authUser: normalizeAuthUser(result.data.user),
      authError: null,
      // `backupStatus` is only included by the server for owner callers
      // (verification.md AC-614). The envelope is typed as optional, so
      // a missing field lands here as `undefined` and the badge
      // component stays hidden for non-owners without a second branch.
      backupStatus: result.data.backupStatus,
    });
  },

  logout: async () => {
    const userId = get().authUser?.id;
    useProjectStore.getState().clearMutationError();
    // The server ends the session and this device's push registration
    // together (AC-655).
    const subscription = await getCurrentSubscription().catch(() => null);
    const result = await authApi.logout(subscription?.endpoint);
    // Only the server can remove the cookie, so the login screen must not
    // show while the session may still be valid (AC-883).
    if (!result.ok && !result.sessionExpired) {
      // The session may have ended meanwhile; the next user must not see this.
      if (userId && get().authUser?.id === userId) {
        useProjectStore.setState({ mutationError: STRINGS.auth.logoutFailed });
      }
      return;
    }
    await subscription?.unsubscribe().catch(() => undefined);
    set({
      authUser: null,
      authError: null,
      backupStatus: undefined,
    });
    clearDownstreamState();
  },

  checkSession: async () => {
    const shown = get().authUser;
    set({ serverUnreachable: false });
    const result = await authApi.me();
    // Signed out or replaced meanwhile: the answer is about an earlier session.
    if (get().authUser?.id !== shown?.id) return 'changed';

    if (!result.ok && result.sessionExpired) {
      // Without a signed-in user nothing expired: a first load is refused too.
      if (shown) get().handleSessionExpired();
      else set({ sessionChecked: true });
      return 'changed';
    }

    // /api/auth/me returns `{ user: { ... } }` — same envelope as
    // /api/auth/login (consolidation review E F-7). The shape is
    // still untrusted at runtime (the server is reasonable but this
    // is a network boundary), so validate the critical string fields
    // before committing to the store — the same defensive shape the
    // pre-envelope version kept.
    const user = result.ok ? result.data?.user : undefined;
    if (
      result.ok &&
      user &&
      typeof user.username === 'string' &&
      typeof user.displayName === 'string'
    ) {
      // AC-120: the server value is authoritative. On
      // hydration, overwrite any stale localStorage cache and re-apply
      // the scheme so a cache mismatch does not survive the round-trip.
      if (
        user.themePreference === 'light' ||
        user.themePreference === 'dark' ||
        user.themePreference === 'system'
      ) {
        writeCachedPreference(user.themePreference);
        applyThemePreference(user.themePreference);
      }
      const confirmed = shown?.id === user.id;
      // Tabs share the cookie, so another user may have signed in elsewhere.
      if (shown && !confirmed) clearDownstreamState();
      set({
        authUser: normalizeAuthUser(user),
        sessionChecked: true,
        backupStatus: result.data.backupStatus,
      });
      if (confirmed) return 'confirmed';
      void useProjectStore.getState().fetchProjects();
      return 'changed';
    }

    // Nothing about the session, so a signed-in user stays; the backup status
    // is unknown until a check succeeds.
    set({ serverUnreachable: !shown, backupStatus: undefined });
    return 'no-answer';
  },

  handleSessionExpired: () => {
    set({
      authUser: null,
      authError: STRINGS.auth.sessionExpiredLogin,
      sessionChecked: true,
      backupStatus: undefined,
    });
    clearDownstreamState();
  },

  /**
   * Self-update the user's color-scheme preference.
   *
   * Applied optimistically, reconciled with the server response,
   * reverted on failure. The UI must flip before the round-trip completes
   * (AC-848). The optimistic leg updates:
   *   1. The in-memory `authUser.themePreference`,
   *   2. The localStorage cache (so a reload without a new session
   *      hydration still paints the chosen scheme via the pre-paint
   *      script in public/theme-init.js),
   *   3. The document root via `applyThemePreference`.
   *
   * On success the server-returned user replaces the optimistic one. On
   * failure all three of the above are reverted to the pre-click state,
   * and the error is surfaced via the projectStore mutation-error banner
   * (AC-755) — the same mechanism other failed mutations use.
   */
  updateThemePreference: async (value: ThemePreference) => {
    const previousUser = get().authUser;
    if (!previousUser) return;
    const previousPreference = previousUser.themePreference;
    if (previousPreference === value) return;
    const previousCache = readCachedPreference();

    // --- Optimistic leg ----------------------------------------------------
    set({ authUser: { ...previousUser, themePreference: value } });
    writeCachedPreference(value);
    applyThemePreference(value);

    const result = await authApi.updateSelf({ themePreference: value });
    // Signed out or replaced meanwhile: a late answer must not bring them back.
    if (get().authUser?.id !== previousUser.id) return;

    if (!result.ok) {
      // Revert the optimistic local state FIRST so the login screen
      // (or whichever view the user lands on) reflects the last
      // server-authoritative value, not a theme the server never
      // accepted. This applies to both the session-expired and the
      // generic-error branches.
      set({ authUser: { ...previousUser, themePreference: previousPreference } });
      writeCachedPreference(previousCache);
      applyThemePreference(previousPreference);

      if (result.sessionExpired) {
        get().handleSessionExpired();
        return;
      }
      // Surface the server-supplied message (or the canonical German
      // fallback for empty-message paths). Reuses the projectStore
      // mutation-error banner so the feedback surface stays consistent
      // with AC-755.
      useProjectStore.setState({
        mutationError: result.error.message || STRINGS.errors.mutationFailed,
      });
      return;
    }

    // --- Reconcile with server response -----------------------------------
    // Replace the optimistic user with the server-returned profile so any
    // other server-authoritative fields on the projection stay in sync.
    // Defensive shape check matches checkSession above.
    const serverUser = result.data?.user;
    if (
      serverUser &&
      typeof serverUser.username === 'string' &&
      typeof serverUser.displayName === 'string'
    ) {
      if (serverUser.id !== previousUser.id) {
        await get().checkSession();
        return;
      }
      set({ authUser: normalizeAuthUser(serverUser) });
      writeCachedPreference(serverUser.themePreference);
      applyThemePreference(serverUser.themePreference);
    }
  },

  /**
   * Self-update the user's push-mute flag.
   *
   * AC-658 + AC-754: applied optimistically, reverts on
   * failure. Same shape as `updateThemePreference` above — the only
   * fields that diverge are the local-cache side effects (pushMuted has
   * none; the server value is the single source of truth).
   */
  updatePushMuted: async (value: boolean) => {
    const previousUser = get().authUser;
    if (!previousUser) return;
    if (previousUser.pushMuted === value) return;

    // --- Optimistic leg ----------------------------------------------------
    set({ authUser: { ...previousUser, pushMuted: value } });

    const result = await authApi.updateSelf({ pushMuted: value });
    // As in `updateThemePreference`.
    if (get().authUser?.id !== previousUser.id) return;

    if (!result.ok) {
      // Revert to the pre-click state. Match the theme-preference
      // handler: surface the session-expired path through the central
      // helper so the UI bounces to the login screen, and surface
      // every other failure via the mutation-error banner.
      set({ authUser: previousUser });

      if (result.sessionExpired) {
        get().handleSessionExpired();
        return;
      }
      useProjectStore.setState({
        mutationError: result.error.message || STRINGS.errors.mutationFailed,
      });
      return;
    }

    // Reconcile with the server-returned profile. Defensive shape check
    // matches `checkSession` and `updateThemePreference`.
    const serverUser = result.data?.user;
    if (
      serverUser &&
      typeof serverUser.username === 'string' &&
      typeof serverUser.displayName === 'string'
    ) {
      if (serverUser.id !== previousUser.id) {
        await get().checkSession();
        return;
      }
      set({ authUser: normalizeAuthUser(serverUser) });
    }
  },
}));

/**
 * Standalone password-change action. Does not affect auth state (the session
 * stays valid), so it lives outside the store. UI components can import this
 * instead of reaching for @/api/client directly.
 */
export async function changePassword(currentPassword: string, newPassword: string) {
  // This device keeps its push registration; the others lose theirs (AC-676).
  const subscription = await getCurrentSubscription().catch(() => null);
  const result = await authApi.changePassword(currentPassword, newPassword, subscription?.endpoint);
  if (!result.ok && result.sessionExpired) {
    useAuthStore.getState().handleSessionExpired();
  }
  return result;
}
