/**
 * The limits of a message on a project (data-model.md §5.19) — one rule for
 * the form, the write path and the archive import.
 */

/** In characters (Unicode code points), as the database and Ajv count them. */
export const MESSAGE_TEXT_MAX = 2000;

/** At least one character that is not blank. */
export const MESSAGE_TEXT_PATTERN = '\\S';

export function isOverMessageLimit(text: string): boolean {
  return [...text].length > MESSAGE_TEXT_MAX;
}

export function isMessageText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    new RegExp(MESSAGE_TEXT_PATTERN).test(value) &&
    !isOverMessageLimit(value)
  );
}
