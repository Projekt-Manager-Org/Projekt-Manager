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
   * if the save failed.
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

/** Whether leaving has to ask. */
export function hasUnsavedInput(): boolean {
  return questions > 0 || [...held].some((input) => !input.leave);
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

/** Saves the fields that save when left; `false` if a save failed. */
export async function leaveFields(): Promise<boolean> {
  const saves = await Promise.all([...held].map((input) => input.leave?.()));
  return !saves.includes(false);
}

/** Whether the user may leave: nothing is unsaved, or they gave it up. */
export async function confirmLeave(): Promise<boolean> {
  if (!(await leaveFields())) return false;
  while ([...held].some((input) => input.saving)) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  if (!hasUnsavedInput()) return true;
  if (!(await confirmDiscard())) return false;
  [...held].forEach((input) => input.onDiscard?.());
  return true;
}
