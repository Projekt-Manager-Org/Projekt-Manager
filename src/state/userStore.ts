/**
 * User management state — list, create, update, deactivate, reactivate.
 *
 * Only accessible to users with user:read / user:manage permissions.
 * Follows the same pattern as projectStore.
 */

import { create } from 'zustand';
import type { User } from '@/domain/types';
import { userApi } from '@/api/client';
import { createAnswerOrder } from './answerOrder';
import { useAuthStore } from './authStore';
import { handleSessionExpired } from './sessionExpired';

/**
 * The user with the number of projects they are assigned to, archived ones
 * included, from `GET /api/users/:id`.
 */
export type UserDetail = User & { assignedProjectCount: number };

const listAnswers = createAnswerOrder();

interface UserState {
  users: User[];
  total: number;
  loading: boolean;
  error: string | null;

  fetchUsers: () => Promise<void>;
  /** `null`: the load failed and `error` says why, or the session expired. */
  fetchUserDetail: (id: string) => Promise<UserDetail | null>;
  createUser: (data: {
    username: string;
    displayName: string;
    password: string;
    roles: string[];
    email?: string | null;
  }) => Promise<boolean>;
  updateUser: (
    id: string,
    data: {
      displayName?: string;
      roles?: string[];
      email?: string | null;
    },
  ) => Promise<boolean>;
  deactivateUser: (id: string) => Promise<boolean>;
  reactivateUser: (id: string) => Promise<boolean>;
  deleteUser: (id: string) => Promise<boolean>;
  resetPassword: (id: string, newPassword: string) => Promise<boolean>;
  clearError: () => void;
}

export const useUserStore = create<UserState>((set, get) => ({
  users: [],
  total: 0,
  loading: true,
  error: null,

  fetchUsers: async () => {
    set({ loading: true, error: null });
    const isUsable = listAnswers('users');
    const result = await userApi.list();
    if (!isUsable()) return;

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return;
      }
      set({ loading: false, error: result.error.message });
      return;
    }

    set({
      users: result.data.users,
      total: result.data.total,
      loading: false,
    });
  },

  fetchUserDetail: async (id) => {
    set({ error: null });
    const result = await userApi.get(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return null;
      }
      set({ error: result.error.message });
      return null;
    }

    return result.data;
  },

  createUser: async (data) => {
    set({ error: null });
    const result = await userApi.create(data);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    await get().fetchUsers();
    return true;
  },

  updateUser: async (id, data) => {
    set({ error: null });
    const signedIn = useAuthStore.getState().authUser?.id;
    const result = await userApi.update(id, data);
    // Signed out meanwhile (AC-877): the next user must not see the outcome.
    if (useAuthStore.getState().authUser?.id !== signedIn) return false;

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      users: s.users.map((u) => (u.id === id ? result.data : u)),
    }));
    return true;
  },

  deactivateUser: async (id) => {
    set({ error: null });
    const result = await userApi.deactivate(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      users: s.users.map((u) => (u.id === id ? result.data : u)),
    }));
    return true;
  },

  reactivateUser: async (id) => {
    set({ error: null });
    const result = await userApi.reactivate(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      users: s.users.map((u) => (u.id === id ? result.data : u)),
    }));
    return true;
  },

  deleteUser: async (id) => {
    set({ error: null });
    const result = await userApi.delete(id);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    set((s) => ({
      users: s.users.filter((u) => u.id !== id),
      total: s.total - 1,
    }));
    return true;
  },

  resetPassword: async (id, newPassword) => {
    set({ error: null });
    const result = await userApi.resetPassword(id, newPassword);

    if (!result.ok) {
      if (result.sessionExpired) {
        handleSessionExpired();
        return false;
      }
      set({ error: result.error.message });
      return false;
    }

    return true;
  },

  clearError: () => set({ error: null }),
}));
