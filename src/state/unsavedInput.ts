/**
 * What would be lost if the user left now (AC-877, AC-878, AC-879). A form
 * registers its input through `useUnsavedInput`, a field that saves when the
 * user leaves it through `useFieldSavedWhenLeft`; `LeaveGuard` and the sign-out
 * ask here.
 */

import { STRINGS } from '@/config/strings';
import { useConfirmStore } from './confirmStore';

/** A connection can hang for minutes without an error (#1529). */
const MAX_WAIT_MS = 10_000;

export interface RunningSave {
  /** Resolves to `false` if the save failed. */
  outcome: Promise<boolean>;
  startedAt: number;
}

export interface HeldInput {
  /** Its save is running: leaving waits for the outcome before it asks. */
  saving?: boolean;
  /**
   * Saves a field that saves when left, instead of asking. Returns the same
   * save until newer text is sent.
   */
  leave?: () => RunningSave | undefined;
  /** Closes a dialog that would stay open after a view change. */
  onDiscard?: () => void;
}

interface Entry {
  /** With `saving`, when the save began. */
  since: number;
  released: Promise<void>;
}

const held = new Map<HeldInput, Entry>();
/** Open questions; a second one replaces the first a moment before it ends. */
let questions = 0;

/** The browser shows its own question, with its own text (AC-879). */
function askBrowser(event: BeforeUnloadEvent) {
  event.preventDefault();
}

/** Registers input that would be lost; returns its release. */
export function holdInput(input: HeldInput): () => void {
  if (held.size === 0) window.addEventListener('beforeunload', askBrowser);
  let resolve: () => void;
  const released = new Promise<void>((r) => {
    resolve = r;
  });
  held.set(input, { since: Date.now(), released });
  return () => {
    held.delete(input);
    if (held.size === 0) window.removeEventListener('beforeunload', askBrowser);
    resolve();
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

async function ask(message: string, confirmLabel: string): Promise<boolean> {
  questions += 1;
  try {
    return await useConfirmStore.getState().request(message, {
      confirmLabel,
      cancelLabel: STRINGS.ui.keepEditing,
      focusCancel: true,
    });
  } finally {
    questions -= 1;
  }
}

export function confirmDiscard(): Promise<boolean> {
  return ask(STRINGS.ui.discardInputConfirm, STRINGS.ui.discardInput);
}

/** Whether `answer` came within `MAX_WAIT_MS` of `startedAt`. */
async function isInTime(answer: Promise<unknown>, startedAt: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), startedAt + MAX_WAIT_MS - Date.now());
  });
  return Promise.race([answer.then(() => true), tooLong]).finally(() => clearTimeout(timer));
}

/**
 * Waits for the running saves: whether every field was saved, or, if a save has
 * no answer in time, the next answer still to come.
 */
async function savesDone(): Promise<{ fieldsSaved: boolean } | { answer: Promise<void> }> {
  const outcomes = new Map<RunningSave, boolean>();
  // While one save is waited for, the user can type on, here or elsewhere: only
  // its answer may wake this, because `leave` takes the focus from a field.
  for (;;) {
    const saves = [...held.keys()].flatMap((input) => input.leave?.() ?? []);
    const running = saves.filter((save) => !outcomes.has(save));
    const formSaves = [...held].filter(([input]) => input.saving).map(([, entry]) => entry);
    if (running.length + formSaves.length === 0) {
      return { fieldsSaved: saves.every((save) => outcomes.get(save)) };
    }
    const answer = Promise.race([
      ...formSaves.map((entry) => entry.released),
      ...running.map(async (save) => void outcomes.set(save, await save.outcome)),
    ]);
    const oldest = Math.min(
      ...running.map((save) => save.startedAt),
      ...formSaves.map((entry) => entry.since),
    );
    if (!(await isInTime(answer, oldest))) return { answer };
  }
}

/** Whether the user may leave: nothing is unsaved, or they gave it up. */
export async function confirmLeave(): Promise<boolean> {
  const saves = await savesDone();
  let leave: boolean;
  if ('answer' in saves) {
    // The save goes on: it may be stored already.
    const question = ask(STRINGS.ui.saveUnconfirmed, STRINGS.ui.leaveAnyway);
    const answered = saves.answer.then(() => 'answered' as const);
    const first = await Promise.race([question, answered]);
    if (first === 'answered') {
      useConfirmStore.getState().resolve(false);
      await question;
      return confirmLeave();
    }
    leave = first;
  } else {
    // A field just saved is still held until its next render.
    const onlyFields = [...held.keys()].every((input) => input.leave);
    if (saves.fieldsSaved && questions === 0 && onlyFields) return true;
    leave = await confirmDiscard();
  }
  if (!leave) return false;
  [...held.keys()].forEach((input) => input.onDiscard?.());
  return true;
}
