/**
 * What would be lost if the user left now (AC-877, AC-878, AC-879). A form
 * registers its input through `useUnsavedInput`, a field that saves when the
 * user leaves it through `useFieldSavedWhenLeft`; `LeaveGuard` and the sign-out
 * ask here.
 */

import { STRINGS } from '@/config/strings';
import { useConfirmStore } from './confirmStore';

export interface HeldInput {
  /** Its save is running: leaving waits for the outcome instead of asking. */
  saving?: boolean;
  /**
   * Saves a field that saves when left, instead of asking. Resolves to `false`
   * if the save failed. Returns the same promise until newer text is sent.
   */
  leave?: () => Promise<boolean> | undefined;
  /** Closes a dialog that would stay open after a view change. */
  onDiscard?: () => void;
}

const held = new Set<HeldInput>();
/** Resolved whenever an entry comes or goes. */
let waiting: (() => void)[] = [];
/** Open questions; a second one replaces the first a moment before it ends. */
let questions = 0;

function resumeWaiting() {
  const resolves = waiting;
  waiting = [];
  resolves.forEach((resolve) => resolve());
}

/** The browser shows its own question, with its own text (AC-879). */
function askBrowser(event: BeforeUnloadEvent) {
  event.preventDefault();
}

/** Registers input that would be lost; returns its release. */
export function holdInput(input: HeldInput): () => void {
  if (held.size === 0) window.addEventListener('beforeunload', askBrowser);
  held.add(input);
  resumeWaiting();
  return () => {
    held.delete(input);
    if (held.size === 0) window.removeEventListener('beforeunload', askBrowser);
    resumeWaiting();
  };
}

/** Whether leaving has to wait for `confirmLeave`. */
export function hasUnsavedInput(): boolean {
  return questions > 0 || held.size > 0;
}

/**
 * While the question is open, the field beneath has lost the focus to it but
 * must not save.
 */
export function isAskingToDiscard(): boolean {
  return questions > 0;
}

export async function confirmDiscard(): Promise<boolean> {
  questions += 1;
  try {
    return await useConfirmStore.getState().request(STRINGS.ui.discardInputConfirm, {
      confirmLabel: STRINGS.ui.discardInput,
      cancelLabel: STRINGS.ui.keepEditing,
      focusCancel: true,
    });
  } finally {
    questions -= 1;
  }
}

/** Whether the user may leave: nothing is unsaved, or they gave it up. */
export async function confirmLeave(): Promise<boolean> {
  const outcomes = new Map<Promise<boolean>, boolean>();
  let saves: Promise<boolean>[];
  // While one save is waited for, the user can type on, here or elsewhere.
  for (;;) {
    saves = [...held].flatMap((input) => input.leave?.() ?? []);
    const next = saves.find((save) => !outcomes.has(save));
    if (next) outcomes.set(next, await next);
    else if ([...held].some((input) => input.saving)) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else break;
  }
  const fieldsSaved = saves.every((save) => outcomes.get(save));
  // A field just saved is still held until its next render.
  if (fieldsSaved && questions === 0 && [...held].every((input) => input.leave)) return true;
  if (!(await confirmDiscard())) return false;
  [...held].forEach((input) => input.onDiscard?.());
  return true;
}
