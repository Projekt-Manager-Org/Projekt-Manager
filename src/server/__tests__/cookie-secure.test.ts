/**
 * The session cookie's `Secure` flag — set by the deployed system
 * (AC-775).
 *
 * `getCookieSecure()` reads the validated env; the mock feeds it
 * production without running the production startup guards. The source
 * pin proves the sign-in route takes its flag from it.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/env.js')>();
  return { ...actual, getEnv: () => env.current };
});

const { getCookieSecure } = await import('../config/index.js');

beforeEach(() => {
  env.current = {};
});

describe('AC-775: Secure session cookie', () => {
  it('is Secure in production', () => {
    env.current = { NODE_ENV: 'production' };
    expect(getCookieSecure()).toBe(true);
  });

  it('the sign-in route sets the flag from getCookieSecure()', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const authTs = readFileSync(path.resolve(here, '../routes/auth.ts'), 'utf8');
    expect(authTs).toMatch(/setCookie\(\s*'session'[\s\S]{0,200}?secure:\s*getCookieSecure\(\)/);
  });
});
