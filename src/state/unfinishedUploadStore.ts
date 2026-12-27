/**
 * Files the signed-in user picked whose upload never arrived (AC-875, AC-876).
 *
 * The upload queue dies with the page, so the browser remembers the name of
 * each picked file until it has arrived. An upload holds a Web Lock for as
 * long as an open page has it; the browser frees it when the page goes, even
 * without warning. A remembered file without a lock is unfinished.
 *
 * One localStorage key per file, because several tabs may write at once.
 * Where the browser blocks its storage, nothing is remembered.
 */

import { create } from 'zustand';
import { useAuthStore } from './authStore';

const KEY_PREFIX = 'unfinished-upload';

interface RememberedFile {
  fileName: string;
  /** ISO timestamp. */
  pickedAt: string;
  /** Null until the server has issued one. */
  attachmentId: string | null;
}

export interface UnfinishedUpload extends RememberedFile {
  /** Its localStorage key, also the name of its lock. */
  key: string;
}

/** What a running upload does with its remembered file. */
export interface RememberedUpload {
  setAttachmentId: (attachmentId: string) => void;
  /** The file has arrived, or the user knows that it will not. */
  forget: () => void;
  /** This page no longer has the upload. */
  release: () => void;
}

interface UnfinishedUploadState {
  /** As found when the project was opened, oldest first. */
  byProject: Record<string, UnfinishedUpload[]>;

  load: (projectId: string) => Promise<void>;
  /** The user picks a file: one unfinished file of that name is no longer missing. */
  dropRepicked: (projectId: string, fileName: string) => void;
  /** Files that arrived although their page did not live to see it. */
  dropArrived: (projectId: string, attachmentIds: string[]) => void;
  dismiss: (projectId: string) => void;
}

function withStorage<T>(access: (storage: Storage) => T, blocked: T): T {
  try {
    return access(window.localStorage);
  } catch {
    return blocked;
  }
}

function keyPrefix(projectId: string): string {
  return `${KEY_PREFIX}:${useAuthStore.getState().authUser?.id}:${projectId}:`;
}

function write(key: string, file: RememberedFile): void {
  withStorage((storage) => storage.setItem(key, JSON.stringify(file)), undefined);
}

function remove(key: string): void {
  withStorage((storage) => storage.removeItem(key), undefined);
}

function parse(key: string, value: string | null): UnfinishedUpload[] {
  try {
    const { fileName, pickedAt, attachmentId } = JSON.parse(value ?? '') as RememberedFile;
    if (typeof fileName !== 'string' || Number.isNaN(Date.parse(pickedAt))) return [];
    return [{ key, fileName, pickedAt, attachmentId }];
  } catch {
    return [];
  }
}

function readAll(projectId: string): UnfinishedUpload[] {
  const prefix = keyPrefix(projectId);
  return withStorage(
    (storage) =>
      Object.keys(storage)
        .filter((key) => key.startsWith(prefix))
        .flatMap((key) => parse(key, storage.getItem(key))),
    [],
  ).sort((a, b) => a.pickedAt.localeCompare(b.pickedAt));
}

/** Frees the lock of each upload this page has, by the lock's name. */
const heldLocks = new Map<string, () => void>();

function holdLock(name: string): void {
  const released = new Promise<void>((resolve) => heldLocks.set(name, resolve));
  // Rejected where the browser blocks its storage.
  navigator.locks.request(name, () => released).catch(() => undefined);
}

// The browser may keep a page the user leaves, locks included, and bring it
// back with its uploads still running or failed.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => heldLocks.forEach((free) => free()));
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) [...heldLocks.keys()].forEach(holdLock);
  });
}

export function rememberUpload(
  projectId: string,
  clientId: string,
  fileName: string,
): RememberedUpload {
  const key = keyPrefix(projectId) + clientId;
  const file: RememberedFile = {
    fileName,
    pickedAt: new Date().toISOString(),
    attachmentId: null,
  };
  // Before the write, so that no other tab finds the file without its lock.
  holdLock(key);
  write(key, file);
  return {
    setAttachmentId: (attachmentId) => write(key, { ...file, attachmentId }),
    forget: () => remove(key),
    release: () => {
      heldLocks.get(key)?.();
      heldLocks.delete(key);
    },
  };
}

export const useUnfinishedUploadStore = create<UnfinishedUploadState>((set, get) => {
  function drop(projectId: string, files: UnfinishedUpload[]): void {
    const keys = files.map((file) => file.key);
    keys.forEach(remove);
    set((s) => ({
      byProject: {
        ...s.byProject,
        [projectId]: (s.byProject[projectId] ?? []).filter((file) => !keys.includes(file.key)),
      },
    }));
  }

  return {
    byProject: {},

    load: async (projectId) => {
      const before = new Set(readAll(projectId).map((file) => file.key));
      const { held = [] } = await navigator.locks.query();
      const uploading = new Set(held.map((lock) => lock.name));
      // Read on both sides of the query: a file picked or arrived meanwhile is not missing.
      const files = readAll(projectId).filter(
        (file) => before.has(file.key) && !uploading.has(file.key),
      );
      set((s) => ({ byProject: { ...s.byProject, [projectId]: files } }));
    },

    dropRepicked: (projectId, fileName) => {
      const repicked = get().byProject[projectId]?.find((file) => file.fileName === fileName);
      if (repicked) drop(projectId, [repicked]);
    },

    dropArrived: (projectId, attachmentIds) =>
      drop(
        projectId,
        readAll(projectId).filter(
          ({ attachmentId }) => attachmentId !== null && attachmentIds.includes(attachmentId),
        ),
      ),

    dismiss: (projectId) => drop(projectId, get().byProject[projectId] ?? []),
  };
});
