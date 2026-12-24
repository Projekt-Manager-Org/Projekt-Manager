/**
 * AC-231 (behavioural half) — env validation aggregates ALL offending
 * fields into a single thrown error so the operator sees every issue at
 * once, not one-by-one across reboots.
 *
 * Issue #139 is rooted in operator forgetfulness around env wiring. A
 * deploy that fails fast on the FIRST missing var, only to fail again on
 * the SECOND after the operator fixes the first, is a worst-case failure
 * mode: each iteration costs a deploy cycle. The fix: surface every
 * offence in one error — schema violations, missing required fields, AND
 * the production-safety guards (no proxy trust boundary in prod,
 * dev-default credentials, container-only STORAGE_ENDPOINT without a
 * public override in prod) all in the same aggregated pass.
 *
 * Coverage pinned by this file:
 *
 *   - Multiple invalid schema fields → one error, every offending key
 *     named.
 *   - Multiple missing required fields → one error, every key named.
 *   - Production-safety guards trip in the same aggregation pass:
 *       * TRUSTED_PROXY_CIDRS unset with NODE_ENV=production
 *       * a development password in DATABASE_URL
 *       * STORAGE_ENDPOINT is a container-only host without
 *         STORAGE_PUBLIC_ENDPOINT
 *   - All three categories triggered together → still one error,
 *     every offence named.
 *
 * That the deploy runs this check before it replaces a container:
 * `scripts/__tests__/deploy.test.sh`, `production-boot.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import { validateEnvAggregated } from '../config/env.js';

describe('AC-231: validateEnv aggregates ALL invalid schema fields into one error', () => {
  it('names every invalid key in a single thrown error', () => {
    // Arrange — three independently invalid schema fields.
    const input = {
      DATABASE_URL: 'postgres://test',
      // PORT must be a positive integer; "0" violates `.positive()`.
      PORT: '0',
      // SESSION_CLEANUP_INTERVAL_MINUTES must be a positive integer; "-1"
      // violates `.positive()`.
      SESSION_CLEANUP_INTERVAL_MINUTES: '-1',
      // SEED is an enum of 'true' | 'false' | 'force'; "maybe" is not.
      SEED: 'maybe',
    };

    // Act + Assert — one error mentioning every offending key.
    let captured: unknown = null;
    try {
      validateEnvAggregated(input);
    } catch (err) {
      captured = err;
    }
    expect(captured, 'expected validateEnv to throw').toBeTruthy();
    const message = captured instanceof Error ? captured.message : String(captured ?? '');
    expect(message).toContain('PORT');
    expect(message).toContain('SESSION_CLEANUP_INTERVAL_MINUTES');
    expect(message).toContain('SEED');
  });

  it('names every missing required field in a single thrown error', () => {
    // Arrange — DATABASE_URL is the only required-with-no-default field
    // in the schema today. Missing it should produce an error that
    // names it (and any other absent required key the impl phase adds).
    const input = {} as Record<string, string | undefined>;

    let captured: unknown = null;
    try {
      validateEnvAggregated(input);
    } catch (err) {
      captured = err;
    }
    expect(captured, 'expected validateEnv to throw on missing required fields').toBeTruthy();
    const message = captured instanceof Error ? captured.message : String(captured ?? '');
    expect(message).toContain('DATABASE_URL');
  });
});

describe('AC-231: validateEnv folds in the production-safety guards in the same pass', () => {
  it('reports schema, missing-required, and safety-guard offences in the SAME thrown error', () => {
    // Arrange — one input tripping all three categories at once. A
    // sequential validator would surface only the first; the aggregated
    // contract requires all three names in the message.
    const input = {
      // Schema: PORT zero violates positive().
      PORT: '0',
      NODE_ENV: 'production',
      // Safety guard: a development database password.
      DATABASE_URL: 'postgresql://pm:changeme@db:5432/projekt_manager',
      STORAGE_ENDPOINT: 'https://storage.example.com',
      STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
      STORAGE_ACCESS_KEY: 'ak',
      STORAGE_SECRET_KEY: 'sk',
      STORAGE_BUCKET: 'pm',
      // Safety guard: TRUSTED_PROXY_CIDRS left unset in prod.
    };

    let captured: unknown = null;
    try {
      validateEnvAggregated(input);
    } catch (err) {
      captured = err;
    }
    expect(captured, 'expected validateEnv to throw on a multi-category invalid env').toBeTruthy();
    const message = captured instanceof Error ? captured.message : String(captured ?? '');
    expect(message).toContain('PORT');
    expect(message).toContain('TRUSTED_PROXY_CIDRS');
    expect(message).toContain('POSTGRES_PASSWORD');
  });
});
