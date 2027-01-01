/**
 * Takes the second click of a double click on a button that closes its form,
 * dialog or side panel (AC-950). An invisible layer over the whole page, for a
 * moment.
 *
 * One listener on the document, not a call at each button: a form also closes
 * when the server has answered, and signing in or out replaces the whole app.
 * It knows a form or dialog by its markup, so an overlay without `<form>` needs
 * `role="dialog"`.
 */

import styles from './clickShield.module.css';

/** The Windows default for the time between the two clicks of a double click. */
const DOUBLE_CLICK_MS = 500;

export function startClickShield(): void {
  // Capturing: a handler that stops the event must not hide the click.
  document.addEventListener('click', shieldOnceClosed, { capture: true });
}

function shieldOnceClosed(event: MouseEvent): void {
  // 0: the button was pressed with the keyboard.
  if (event.detail === 0 || !(event.target instanceof Element)) return;
  const surface = event.target.closest('button')?.closest('form, [role="dialog"]');
  if (!surface) return;

  let shield: HTMLElement | undefined;
  const observer = new MutationObserver(() => {
    if (surface.isConnected) return;
    observer.disconnect();
    shield = coverPage();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => {
    observer.disconnect();
    shield?.remove();
  }, DOUBLE_CLICK_MS);
}

function coverPage(): HTMLElement {
  const shield = document.createElement('div');
  shield.className = styles.shield!;
  shield.setAttribute('aria-hidden', 'true');
  // Pressing the mouse on it would take the focus from the field that just got
  // it back, and a field that saves when left would save.
  shield.addEventListener('mousedown', (event) => event.preventDefault());
  document.body.append(shield);
  return shield;
}
