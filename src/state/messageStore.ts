/**
 * Messages per project (ui/project-detail.md §8.15.12). `byProject` holds the
 * loaded lists; `loadErrorByProject` a failed load's German message, shown in
 * place of the list (AC-904).
 */

import { create } from 'zustand';
import { messageApi } from '@/api/client';
import { STRINGS } from '@/config/strings';
import type { ProjectMessage } from '@/domain/types';
import { createAnswerOrder } from './answerOrder';
import { handleSessionExpired } from './sessionExpired';

const listAnswers = createAnswerOrder();

interface MessageState {
  byProject: Record<string, ProjectMessage[]>;
  loadErrorByProject: Record<string, string>;
  fetchForProject: (projectId: string) => Promise<void>;
  /** Resolves to the German error message, or to null once the message is stored. */
  send: (projectId: string, message: { id: string; text: string }) => Promise<string | null>;
}

export const useMessageStore = create<MessageState>((set, get) => ({
  byProject: {},
  loadErrorByProject: {},

  fetchForProject: async (projectId) => {
    const isNewestAnswer = listAnswers(projectId);
    const result = await messageApi.list(projectId).catch(() => null);
    if (result?.ok === false && result.sessionExpired) {
      handleSessionExpired();
      return;
    }
    if (!isNewestAnswer()) return;
    set((s) => {
      const { [projectId]: _cleared, ...loadErrorByProject } = s.loadErrorByProject;
      if (result?.ok) {
        return { byProject: { ...s.byProject, [projectId]: result.data.data }, loadErrorByProject };
      }
      const error = result ? result.error.message : STRINGS.errors.networkError;
      return { loadErrorByProject: { ...loadErrorByProject, [projectId]: error } };
    });
  },

  send: async (projectId, message) => {
    const result = await messageApi.send(projectId, message).catch(() => null);
    if (result?.ok) {
      void get().fetchForProject(projectId);
      return null;
    }
    if (result?.sessionExpired) handleSessionExpired();
    return result ? result.error.message : STRINGS.errors.networkError;
  },
}));
