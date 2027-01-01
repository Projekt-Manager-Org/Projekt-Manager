/**
 * Takes the second click of a double click on a button that closes its question
 * (AC-950). An invisible layer over the whole page, for a moment.
 *
 * Plain DOM, not a component: signing out unmounts the app and the question
 * with it, and the login screen needs the layer too.
 */

import styles from './clickShield.module.css';

/** The Windows default for the time between the two clicks of a double click. */
const DOUBLE_CLICK_MS = 500;

export function shieldFromDoubleClick(): void {
  const shield = document.createElement('div');
  shield.className = styles.shield!;
  shield.setAttribute('aria-hidden', 'true');
  // Pressing the mouse on it would take the focus from the field that just got
  // it back, and a field that saves when left would save.
  shield.addEventListener('mousedown', (event) => event.preventDefault());
  document.body.append(shield);
  setTimeout(() => shield.remove(), DOUBLE_CLICK_MS);
}
