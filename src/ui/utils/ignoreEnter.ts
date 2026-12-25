import type { KeyboardEvent } from 'react';

/**
 * `onKeyDown` of a search field inside a form: the browser would submit the
 * form on Enter, without what the user was about to pick (#1456).
 */
export function ignoreEnter(e: KeyboardEvent<HTMLInputElement>): void {
  if (e.key === 'Enter') e.preventDefault();
}
