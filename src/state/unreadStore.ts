/**
 * The projects unread for the signed-in user (data-model.md §5.20). `loadError`
 * is the last load's German message; the marks loaded before stay (AC-932).
 */

import { create } from 'zustand';
import { unreadApi } from '@/api/client';
import { STRINGS } from '@/config/strings';
import { createAnswerOrder } from './answerOrder';
import { handleSessionExpired } from './sessionExpired';

const listAnswers = createAnswerOrder();

interface UnreadState {
  projectIds: ReadonlySet<string>;
  /** Whether the marks were ever loaded: none known is not none unread (AC-962). */
  loaded: boolean;
  loadError: string | null;
  fetch: () => Promise<void>;
  /** Ends the mark on a project the user views. On failure it stays (AC-930). */
  end: (projectId: string) => Promise<void>;
}

export const useUnreadStore = create<UnreadState>((set, get) => ({
  projectIds: new Set(),
  loaded: false,
  loadError: null,

  fetch: async () => {
    const isNewestAnswer = listAnswers('marks');
    const result = await unreadApi.list().catch(() => null);
    if (result?.ok === false && result.sessionExpired) {
      handleSessionExpired();
      return;
    }
    if (!isNewestAnswer()) return;
    if (result?.ok) {
      set({ projectIds: new Set(result.data.projectIds), loaded: true, loadError: null });
      return;
    }
    set({ loadError: result ? result.error.message : STRINGS.errors.networkError });
  },

  end: async (projectId) => {
    const result = await unreadApi.end(projectId).catch(() => null);
    if (result?.ok) await get().fetch();
    else if (result?.sessionExpired) handleSessionExpired();
  },
}));
