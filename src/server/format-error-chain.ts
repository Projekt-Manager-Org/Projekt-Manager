/**
 * The one place that turns an error into text for a log line, a status
 * record or a wrapping error. Reading `.message` elsewhere fails lint
 * (`ERROR_MESSAGE_READ` in eslint.config.js): Drizzle's own message is only
 * the failed SQL, and the reason ("canceling statement due to lock timeout")
 * is on `cause` (#1421).
 *
 * Imports nothing, so every server directory may use it.
 */

const CAUSED_BY = '\n  caused by: ';

/**
 * The message and code of an error and of each cause behind it, without
 * credentials (AC-620) and without query parameters (#1428). A cause the
 * text already ends with is not repeated.
 */
export function formatErrorChain(err: unknown): string {
  return sanitizeErrorMessage(textOf(err, new Set()) ?? String(err));
}

/** `undefined` for a value that is not an object, or already in `seen`. */
function textOf(err: unknown, seen: Set<unknown>): string | undefined {
  if (!err || typeof err !== 'object' || seen.has(err)) return undefined;
  seen.add(err);
  const own = describe(err);
  const cause = textOf((err as { cause?: unknown }).cause, seen);
  return cause === undefined || own.endsWith(cause) ? own : own + CAUSED_BY + cause;
}

function describe(err: object): string {
  const { message, code } = err as { message?: unknown; code?: unknown };
  const text = failedQueryText(err) ?? (typeof message === 'string' ? message : String(err));
  if (typeof code !== 'string') return text;
  return text ? `${text} (${code})` : code;
}

/**
 * The message of Drizzle's `DrizzleQueryError` without the bound parameters
 * it ends with: they can be a live session token (#1428). `undefined` for
 * any other error. Told by its fields, as this module imports nothing.
 */
function failedQueryText(err: object): string | undefined {
  const { query, params } = err as { query?: unknown; params?: unknown };
  return typeof query === 'string' && Array.isArray(params) ? `Failed query: ${query}` : undefined;
}

/**
 * For a logger that prints the error object itself: `err` as it is, or a
 * copy if a failed query is in its chain, without the query parameters in
 * message, stack and fields.
 */
export function withoutQueryParams(err: unknown): unknown {
  return copyWithoutParams(err, new Set());
}

function copyWithoutParams(err: unknown, seen: Set<unknown>): unknown {
  if (!(err instanceof Error) || seen.has(err)) return err;
  seen.add(err);
  const cause = copyWithoutParams(err.cause, seen);
  const queryText = failedQueryText(err);
  if (queryText === undefined && cause === err.cause) return err;

  const { message: ownMessage, stack } = err;
  const message = queryText ?? ownMessage;
  const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(err);
  delete fields.params;
  return Object.create(Object.getPrototypeOf(err) as object, {
    ...fields,
    cause: { value: cause },
    message: { value: message },
    // The stack starts with the message. A replacer function, because `$'`,
    // which SQL may contain, is a pattern in a replacement string.
    stack: { value: stack?.replace(ownMessage, () => message) },
  });
}

/**
 * Strip credential-like substrings from error text. `formatErrorChain`
 * applies it to everything; call it directly only for text that is not an
 * error, or to pass `knownSecrets`.
 *
 * Patterns covered:
 *   - `postgresql://user:password@host` — replaces with
 *     `postgresql://<redacted>@host`
 *   - query-string `password=...` — replaces the value with `<redacted>`
 *   - literal substrings supplied via `knownSecrets` — replaces with
 *     `<redacted>` (used to scrub PGPASSWORD and similar)
 *
 * Returns a safe fallback when the raw message is empty/missing.
 */
export function sanitizeErrorMessage(
  raw: string,
  knownSecrets: ReadonlyArray<string> = [],
): string {
  if (!raw) return '<no error message>';
  let out = raw;
  // postgresql://user:password@host → postgresql://<redacted>@host
  out = out.replace(/\b(postgres(?:ql)?:\/\/)[^\s:@/]*:[^\s@/]*@/gi, '$1<redacted>@');
  // libpq conninfo form `password=X` (whitespace-delimited) and URL
  // query form `?password=X` / `&password=X`. Both appear in real
  // error surfaces.
  out = out.replace(/\b(password|pwd)=([^&\s]*)/gi, '$1=<redacted>');
  // Literal known-secret substitution — strips any accidental appearance
  // of the current password even outside a URL/query context. Sorted
  // longest-first so a shorter secret that is a substring of a longer
  // one does not partially mask it.
  const secrets = [...knownSecrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    // Escape regex metacharacters in the literal secret.
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'g'), '<redacted>');
  }
  return out;
}
