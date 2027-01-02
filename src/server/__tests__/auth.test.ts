/**
 * API integration tests: Authentication & session management.
 *
 * Runs against a real test database via Fastify inject (no network).
 *
 * Seed users — referenced via SEED_USERS to
 * keep the coupling to `src/server/seed.ts` single-sourced:
 *   - owner (SEED_USERS.owner) — active, owner (admin)
 *   - office (SEED_USERS.office) — active, office
 *   - inactive (SEED_USERS.inactive) — active=false, for AC-396
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import {
  startApp,
  stopApp,
  getApp,
  login,
  authGet,
  authPost,
  authPatch,
  createExpiredSession,
  deactivateUser,
  getDb,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { validateEnvRuntime } from '../config/env.js';
import { updateBackupStatus } from '../repositories/backupStatus.js';

describe('Authentication & Session Management', () => {
  beforeAll(async () => {
    await startApp();
  });

  afterAll(async () => {
    await stopApp();
  });

  // ---------------------------------------------------------------
  // AC-566: Login with valid credentials returns a session and user profile
  // ---------------------------------------------------------------
  describe('AC-566: Login with valid credentials', () => {
    it('returns 200 with session cookie and user profile', async () => {
      const res = await getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: SEED_USERS.owner.username, password: SEED_DEFAULT_PASSWORD },
      });

      expect(res.statusCode).toBe(200);

      const setCookie = res.headers['set-cookie'];
      const cookieStr = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      expect(cookieStr).toMatch(/session=[^;]+/);

      const body = res.json();

      // User profile fields
      expect(body.user).toBeDefined();
      expect(body.user.id).toBeDefined();
      expect(body.user.username).toBe(SEED_USERS.owner.username);
      expect(body.user.displayName).toBe(SEED_USERS.owner.displayName);
      expect(body.user.roles).toEqual(expect.arrayContaining([...SEED_USERS.owner.roles]));
      expect(Array.isArray(body.user.roles)).toBe(true);

      // email may be undefined but the field should exist if set
      expect(body.user).toHaveProperty('email');
    });

    it('AC-552: delivers the session token only in an HttpOnly, SameSite=Strict cookie', async () => {
      const res = await getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: SEED_USERS.owner.username, password: SEED_DEFAULT_PASSWORD },
      });
      expect(res.statusCode).toBe(200);

      const setCookie = res.headers['set-cookie'] ?? [];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
      const token = cookies.map((c) => /^session=([^;]+)/.exec(c)?.[1]).find(Boolean);
      expect(token).toBeDefined();
      // Every cookie carrying it: unreadable by page scripts, withheld
      // from cross-site requests.
      for (const cookie of cookies.filter((c) => c.includes(token!))) {
        const attributes = cookie.split(';').map((a) => a.trim());
        expect(attributes, cookie).toContain('HttpOnly');
        expect(attributes, cookie).toContain('SameSite=Strict');
      }
      // Nowhere else a page script could read it.
      expect(res.body).not.toContain(token);
      for (const [name, value] of Object.entries(res.headers)) {
        if (name !== 'set-cookie') expect(String(value), name).not.toContain(token);
      }
    });

    it('AC-394: never includes passwordHash in the response', async () => {
      const res = await getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: SEED_USERS.owner.username, password: SEED_DEFAULT_PASSWORD },
      });

      const body = res.json();
      expect(body.user).not.toHaveProperty('passwordHash');
    });

    // The cookie and the stored session, each against the nightly end; which
    // night, and the clock changes: `src/domain/__tests__/session.test.ts`.
    it('AC-39: the session and its cookie last until 03:00 in Germany', async () => {
      const loginAt = Date.now();
      const res = await getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: SEED_USERS.owner.username, password: SEED_DEFAULT_PASSWORD },
      });
      expect(res.statusCode).toBe(200);

      const setCookie = res.headers['set-cookie'];
      const cookieStr = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      expect(cookieStr).toBeDefined();

      const maxAgeMatch = /Max-Age=(\d+)/.exec(cookieStr!);
      expect(maxAgeMatch).not.toBeNull();

      // The server-side expiry is what ends the session (AC-572); the
      // cookie alone would let a hardcoded expiry slip through.
      const env = validateEnvRuntime();
      const client = new pg.Client({ connectionString: env.DATABASE_URL });
      await client.connect();
      try {
        const row = await client.query<{ expires_at: Date }>(
          `SELECT s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE u.username = $1 ORDER BY s.expires_at DESC LIMIT 1`,
          [SEED_USERS.owner.username],
        );
        const expiresAt = row.rows[0]!.expires_at;
        const germanTime = new Intl.DateTimeFormat('de-DE', {
          timeZone: 'Europe/Berlin',
          timeStyle: 'medium',
        });
        expect(germanTime.format(expiresAt)).toBe('03:00:00');
        const cookieEndsAt = loginAt + Number(maxAgeMatch![1]) * 1000;
        expect(Math.abs(cookieEndsAt - expiresAt.getTime())).toBeLessThan(60_000);
      } finally {
        await client.end();
      }
    });
  });

  it('AC-396: every failed sign-in returns the same error, in German', async () => {
    const attempts = {
      'wrong password': { username: SEED_USERS.owner.username, password: 'wrong' },
      'unknown username': { username: 'nobody', password: SEED_DEFAULT_PASSWORD },
      'deactivated account': {
        username: SEED_USERS.inactive.username,
        password: SEED_DEFAULT_PASSWORD,
      },
    };
    for (const [reason, payload] of Object.entries(attempts)) {
      const res = await getApp().inject({ method: 'POST', url: '/api/auth/login', payload });

      expect(res.statusCode, reason).toBe(401);
      expect(res.json(), reason).toEqual({
        code: 'INVALID_CREDENTIALS',
        message: 'Anmeldung fehlgeschlagen.',
      });
      expect(res.headers['set-cookie'], reason).toBeUndefined();
    }
  });

  // ---------------------------------------------------------------
  // An authenticated request with a valid session succeeds
  // ---------------------------------------------------------------
  describe('Authenticated request with valid session', () => {
    it('AC-394: the session check names the user and never includes passwordHash', async () => {
      const token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);

      const res = await authGet(token, '/api/auth/me');

      expect(res.statusCode).toBe(200);

      const body = res.json();
      expect(body.user).toBeDefined();
      expect(body.user.id).toBeDefined();
      expect(body.user.username).toBe(SEED_USERS.owner.username);
      expect(body.user.displayName).toBe(SEED_USERS.owner.displayName);
      expect(body.user.roles).toEqual(expect.arrayContaining([...SEED_USERS.owner.roles]));
      expect(body.user).not.toHaveProperty('passwordHash');
    });

    // Sign-in and session check are the status record's only ways out.
    it.each(['owner', 'office', 'worker1', 'bookkeeper'] as const)(
      'AC-614: sign-in and session check carry the backup status for owner and office alone (%s)',
      async (role) => {
        const user = SEED_USERS[role];
        const mayRead = role === 'owner' || role === 'office';
        const signIn = await getApp().inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: user.username, password: SEED_DEFAULT_PASSWORD },
        });
        expect(signIn.statusCode).toBe(200);
        expect('backupStatus' in signIn.json()).toBe(mayRead);

        const check = await authGet(
          await login(user.username, SEED_DEFAULT_PASSWORD),
          '/api/auth/me',
        );
        expect(check.statusCode).toBe(200);
        expect('backupStatus' in check.json()).toBe(mayRead);
      },
    );

    it('AC-974: no sign-in or session check carries what the error fields say', async () => {
      const errors = {
        lastBackupError: 'verify: COPY users, line 1',
        lastDrillError: 'decrypt: no identity matched',
        mirrorError: 'AccessDenied',
      };
      await updateBackupStatus(getDb(), { lastBackupOk: false, lastDrillOk: false, ...errors });

      const { username } = SEED_USERS.owner;
      const signIn = await getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username, password: SEED_DEFAULT_PASSWORD },
      });
      const check = await authGet(await login(username, SEED_DEFAULT_PASSWORD), '/api/auth/me');

      for (const res of [signIn, check]) {
        expect(res.json()).toHaveProperty('backupStatus');
        expect(res.body).not.toMatch(/verify|decrypt|AccessDenied/);
      }
    });

    it('AC-615: hands a refresh the state of the stored status record', async () => {
      const token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      for (const ok of [false, true]) {
        const stored = {
          lastBackupAt: ok ? '2026-06-01T10:00:00.000Z' : '2026-06-01T07:00:00.000Z',
          lastBackupOk: ok,
          lastDrillAt: ok ? '2026-06-01T10:02:00.000Z' : '2026-06-01T07:02:00.000Z',
          lastDrillOk: ok,
        };
        await updateBackupStatus(getDb(), { ...stored, mirrorError: ok ? null : 'AccessDenied' });

        const res = await authGet(token, '/api/auth/me');
        expect(res.statusCode).toBe(200);
        expect(res.json().backupStatus).toEqual({ ...stored, mirrorFailed: !ok });
      }
    });
  });

  // ---------------------------------------------------------------
  // AC-572: A request with an expired session returns an authentication error
  // ---------------------------------------------------------------
  describe('AC-572: Expired session', () => {
    it('returns 401 with SESSION_EXPIRED', async () => {
      // 1. Log in to get a real user ID
      const setupToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      const meRes = await authGet(setupToken, '/api/auth/me');
      const userId = meRes.json().user.id;

      // 2. Create a real expired session in the database
      const expiredToken = await createExpiredSession(userId);

      // 3. Use the expired token — auth middleware must reject it
      const res = await authGet(expiredToken, '/api/auth/me');

      expect(res.statusCode).toBe(401);

      const body = res.json();
      expect(body.code).toBe('SESSION_EXPIRED');
      expect(typeof body.message).toBe('string');
    });
  });

  // ---------------------------------------------------------------
  // AC-28: A request with a valid session token for a deactivated user
  //        returns an authentication error
  // ---------------------------------------------------------------
  describe('AC-28: Valid session for deactivated user', () => {
    it('returns 401 when the user has been deactivated after login', async () => {
      // 1. Log in as an active user — get a valid session token
      const validToken = await login(SEED_USERS.office.username, SEED_DEFAULT_PASSWORD);

      // Confirm the session works before deactivation
      const beforeRes = await authGet(validToken, '/api/auth/me');
      expect(beforeRes.statusCode).toBe(200);
      const userId = beforeRes.json().user.id;

      // 2. Deactivate the user account in the database
      await deactivateUser(userId);

      // 3. Use the same token — auth middleware must reject it
      //    because session validation checks user.active (AC-28)
      const res = await authGet(validToken, '/api/auth/me');

      expect(res.statusCode).toBe(401);

      const body = res.json();
      expect(body.code).toBe('SESSION_EXPIRED');
      expect(typeof body.message).toBe('string');
    });
  });

  // ---------------------------------------------------------------
  // Logout: Session invalidation
  // ---------------------------------------------------------------
  describe('Logout: Session invalidation', () => {
    it('AC-26: the signed-out session reads no project data', async () => {
      // A history entry the browser reloads after sign-out refetches with
      // the old cookie. Client half: `src/ui/auth/__tests__/signedOut.test.tsx`.
      const token = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      const list = await authGet(token, '/api/projects');
      expect(list.statusCode).toBe(200);
      const projectId = (list.json().data as { id: string }[])[0]!.id;
      expect((await authGet(token, `/api/projects/${projectId}`)).statusCode).toBe(200);

      expect((await authPost(token, '/api/auth/logout')).statusCode).toBe(200);

      for (const url of ['/api/projects', `/api/projects/${projectId}`]) {
        const res = await authGet(token, url);
        expect(res.statusCode, url).toBe(401);
        expect(res.body, url).not.toContain(projectId);
      }
    });

    it("AC-551: signing out ends that session and leaves the user's other session signed in", async () => {
      const closing = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
      const other = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);

      expect((await authPost(closing, '/api/auth/logout')).statusCode).toBe(200);

      expect((await authGet(closing, '/api/auth/me')).statusCode).toBe(401);
      expect((await authGet(other, '/api/auth/me')).statusCode).toBe(200);
    });
  });

  it('AC-886: a sign-in ends the session it replaces, and no other', async () => {
    const { username } = SEED_USERS.owner;
    const replaced = await login(username, SEED_DEFAULT_PASSWORD);
    const elsewhere = await login(username, SEED_DEFAULT_PASSWORD);
    const signIn = (password: string) =>
      getApp().inject({
        method: 'POST',
        url: '/api/auth/login',
        cookies: { session: replaced },
        payload: { username: SEED_USERS.worker1.username, password },
      });

    // A refused sign-in replaces nothing.
    expect((await signIn('falsch')).statusCode).toBe(401);
    expect((await authGet(replaced, '/api/auth/me')).statusCode).toBe(200);

    expect((await signIn(SEED_DEFAULT_PASSWORD)).statusCode).toBe(200);
    expect((await authGet(replaced, '/api/auth/me')).statusCode).toBe(401);
    expect((await authGet(elsewhere, '/api/auth/me')).statusCode).toBe(200);
  });

  describe('AC-568: Self-update reaches only own preferences', () => {
    it.each([
      ['roles', { roles: ['owner'] }],
      ['username', { username: 'renamed_by_self' }],
      ['active', { active: false }],
      ['another user id', { id: '00000000-0000-4000-8000-000000000000', pushMuted: true }],
    ])('refuses a body naming %s and changes nothing', async (_, body) => {
      const token = await login(SEED_USERS.worker2.username, SEED_DEFAULT_PASSWORD);
      const before = (await authGet(token, '/api/auth/me')).json().user;

      const res = await authPatch(token, '/api/auth/me', body);

      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect((await authGet(token, '/api/auth/me')).json().user).toEqual(before);
    });
  });

  // ---------------------------------------------------------------
  // AC-116: Self-update with a valid themePreference round-trips
  // AC-116 [crit]
  //
  // Contract pinned here:
  //   - Endpoint:   PATCH /api/auth/me
  //   - Body:       { themePreference?: 'light' | 'dark' | 'system' }
  //   - Response:   200 { user: <UserProfile> } — same envelope as
  //                 GET /api/auth/me and POST /api/auth/login.
  //   - PATCH semantics: omitted fields unchanged.
  //
  // The second GET /api/auth/me proves the value is actually persisted
  // on the user row, not just echoed from the request body. Without
  // the read-back, a broken endpoint that returns the input unchanged
  // would pass the first assertion silently.
  // ---------------------------------------------------------------
  describe('AC-116: Self-update with a valid themePreference', () => {
    it("PATCH /api/auth/me with themePreference='dark' updates the user row", async () => {
      const token = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);

      // Sanity-check the starting state — the worker has not set a
      // preference yet, so the seed default 'system' must be in place.
      // This guards against a regression where the initial value
      // happens to be 'dark' and the assertion below passes by
      // coincidence.
      const beforeRes = await authGet(token, '/api/auth/me');
      expect(beforeRes.statusCode).toBe(200);
      expect(beforeRes.json().user.themePreference).toBe('system');

      // PATCH to 'dark'. 200 OK + enveloped user with the new value.
      const patchRes = await authPatch(token, '/api/auth/me', {
        themePreference: 'dark',
      });
      expect(patchRes.statusCode).toBe(200);
      const patchBody = patchRes.json();
      expect(patchBody.user).toBeDefined();
      expect(patchBody.user.themePreference).toBe('dark');
      // passwordHash must never leak back through any /me path.
      expect(patchBody.user).not.toHaveProperty('passwordHash');

      // Read-back: the next GET /api/auth/me must return 'dark'.
      // This is the load-bearing assertion — proves persistence,
      // not just request echo.
      const afterRes = await authGet(token, '/api/auth/me');
      expect(afterRes.statusCode).toBe(200);
      expect(afterRes.json().user.themePreference).toBe('dark');
    });
  });

  // ---------------------------------------------------------------
  // AC-118: Self-update with an invalid themePreference is rejected
  // AC-118 [crit]
  //
  // A body outside the allowed value set (e.g. themePreference other
  // than 'light' | 'dark' | 'system') is a validation error. The accepted range is exactly
  // those three literals; anything else — here 'ultraviolet' — must
  // be rejected with VALIDATION_ERROR.
  //
  // HTTP status: the codebase returns 422 from validationError()
  // (errors.ts), but some paths return 400 via the fastify schema
  // layer. Match the pattern from projects-crud.test.ts (non-existent customerId) and
  // pin on the range (4xx client error) + the machine-readable code.
  // ---------------------------------------------------------------
  describe('AC-118: Self-update with an invalid themePreference', () => {
    it("PATCH /api/auth/me with themePreference='ultraviolet' returns VALIDATION_ERROR", async () => {
      const token = await login(SEED_USERS.worker1.username, SEED_DEFAULT_PASSWORD);

      const before = (await authGet(token, '/api/auth/me')).json().user;

      // A valid field beside the invalid one: the refusal changes nothing.
      const res = await authPatch(token, '/api/auth/me', {
        themePreference: 'ultraviolet',
        pushMuted: !before.pushMuted,
      });

      // Client error, not server error — validation fires before
      // any DB interaction.
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);

      const body = res.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(typeof body.message).toBe('string');
      expect(body.message.length).toBeGreaterThan(0);

      const after = (await authGet(token, '/api/auth/me')).json().user;
      expect(after.themePreference).toBe(before.themePreference);
      expect(after.pushMuted).toBe(before.pushMuted);
    });
  });
});
