import { it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPatch, getApp } from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';

beforeAll(async () => void (await startApp()));
afterAll(stopApp);

it.each([true, false])(
  'AC-658: every later session of the user reports the mute they set (%s)',
  async (pushMuted) => {
    const { username } = SEED_USERS.owner;
    const token = await login(username, SEED_DEFAULT_PASSWORD);

    const saved = await authPatch(token, '/api/auth/me', { pushMuted });
    expect(saved.json()).toMatchObject({ user: { pushMuted } });

    const signIn = await getApp().inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password: SEED_DEFAULT_PASSWORD },
    });
    expect(signIn.json()).toMatchObject({ user: { pushMuted } });
    const reload = await authGet(await login(username, SEED_DEFAULT_PASSWORD), '/api/auth/me');
    expect(reload.json()).toMatchObject({ user: { pushMuted } });
  },
);
