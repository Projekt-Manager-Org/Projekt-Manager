/**
 * UI state — view mode, board filter, selection.
 *
 * Local-only state that never touches the API.
 * Separated so view concerns don't trigger project refetches.
 */

import { create } from 'zustand';
import type { ViewMode } from '@/domain/types';

/** Shows only the projects that are late, unread for the user, or lack dates. */
export type BoardFilter = 'late' | 'unread' | 'noDates';

interface UIState {
  boardFilter: BoardFilter | null;
  activeView: ViewMode;
  selectedProjectId: string | null;

  setBoardFilter: (filter: BoardFilter | null) => void;
  setView: (view: ViewMode) => void;
  selectProject: (projectId: string | null) => void;
}

/** The user works through a filtered board by opening its projects (AC-957). */
const KEEPS_BOARD_FILTER: readonly ViewMode[] = ['kanban', 'projektDetail'];

export const useUIStore = create<UIState>((set) => ({
  boardFilter: null,
  activeView: 'kanban',
  selectedProjectId: null,

  setBoardFilter: (filter) => {
    set({ boardFilter: filter });
  },

  setView: (view: ViewMode) => {
    set((s) => ({
      activeView: view,
      boardFilter: KEEPS_BOARD_FILTER.includes(view) ? s.boardFilter : null,
      selectedProjectId: null,
    }));
  },

  selectProject: (projectId: string | null) => {
    set({ selectedProjectId: projectId });
  },
}));
