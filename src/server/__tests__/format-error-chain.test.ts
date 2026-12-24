/**
 * Unit tests for `formatErrorChain` — the server's one way to turn an error
 * into text. It walks `err.cause` so wrapped driver errors surface their
 * root cause (#1421).
 *
 * The motivating case: drizzle-orm wraps pg's `ECONNREFUSED` inside a
 * `DrizzleQueryError` whose own message is the failing SQL text. Without
 * walking the cause chain, the operator sees only the cryptic
 * `Failed query: SELECT hash FROM drizzle.__drizzle_migrations …` when
 * Postgres is simply down.
 */

import { DrizzleQueryError } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import { formatErrorChain } from '../format-error-chain.js';

describe('formatErrorChain', () => {
  it('returns a single segment for a plain Error', () => {
    expect(formatErrorChain(new Error('boom'))).toBe('boom');
  });

  it('appends a string `code` when present', () => {
    const err = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    expect(formatErrorChain(err)).toBe('connect failed (ECONNREFUSED)');
  });

  it('walks the cause chain and joins with "caused by"', () => {
    const root = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    const wrapped = Object.assign(new Error('Failed query: SELECT 1'), { cause: root });
    expect(formatErrorChain(wrapped)).toBe(
      'Failed query: SELECT 1\n  caused by: connect ECONNREFUSED 127.0.0.1:5432 (ECONNREFUSED)',
    );
  });

  it('handles a non-Error thrown value', () => {
    expect(formatErrorChain('something broke')).toBe('something broke');
    expect(formatErrorChain(undefined)).toBe('undefined');
    expect(formatErrorChain(null)).toBe('null');
  });

  it('does not loop on a self-referential cause', () => {
    const err = new Error('cycle') as Error & { cause?: unknown };
    err.cause = err;
    expect(formatErrorChain(err)).toBe('cycle');
  });

  // Node reports a connection refused on every address of a host as an
  // `AggregateError` with an empty message (#1421).
  it('names a cause that has only a code', () => {
    const cause = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
    expect(formatErrorChain(new Error('Failed query: SELECT 1', { cause }))).toBe(
      'Failed query: SELECT 1\n  caused by: ECONNREFUSED',
    );
  });

  it('does not repeat a cause the wrapper already quotes', () => {
    const cause = new Error('connect timeout');
    const wrapped = new Error(`upload failed: ${formatErrorChain(cause)}`, { cause });
    expect(formatErrorChain(wrapped)).toBe('upload failed: connect timeout');
  });

  // A failed status write carries the first failure's text as a parameter.
  it('#1428: names the SQL and the reason of a failed database call, not its parameters', () => {
    const reason = 'connect ECONNREFUSED 127.0.0.1:5432';
    const sql = 'update "meta_backup_status" set "last_backup_error" = $1 where "id" = $2';
    const err = new DrizzleQueryError(sql, [`upload: ${reason}`, 1], new Error(reason));
    expect(formatErrorChain(err)).toBe(`Failed query: ${sql}\n  caused by: ${reason}`);
  });

  it('AC-620: removes credentials from every error in the chain', () => {
    const cause = new Error('conninfo was postgresql://pm:hunter2@db:5432/x');
    const text = formatErrorChain(new Error('failed with password=hunter2', { cause }));
    expect(text).toContain('caused by: conninfo was');
    expect(text).not.toContain('hunter2');
  });
});
