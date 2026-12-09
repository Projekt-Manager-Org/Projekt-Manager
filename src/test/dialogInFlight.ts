/**
 * AC-757 check shared by every dialog's test: while the dialog's change is
 * in flight, none of its controls can be used and Escape leaves it open.
 * Each dialog keeps its own test — the helper proves one dialog's wiring.
 */

import { expect } from 'vitest';
import userEvent from '@testing-library/user-event';

/** A promise the test settles by hand — holds a mocked request in flight. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const CONTROLS = 'input, select, textarea, button';

/**
 * Asserts the dialog rooted at `dialog` is locked: every control disabled
 * (on itself or through a disabled fieldset), and Escape neither calls
 * `onClose` nor removes any of the controls.
 */
export async function expectDialogLocked(dialog: HTMLElement, onClose?: () => void) {
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(CONTROLS));
  expect(controls.length).toBeGreaterThan(0);
  for (const control of controls) {
    expect(control, control.outerHTML.slice(0, 120)).toBeDisabled();
  }
  await userEvent.keyboard('{Escape}');
  if (onClose) expect(onClose).not.toHaveBeenCalled();
  for (const control of controls) expect(control).toBeInTheDocument();
}
