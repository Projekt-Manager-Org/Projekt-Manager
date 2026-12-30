/**
 * Push registration lifecycle — who can register a device, which account
 * events end its registration and which leave it (verification.md §15.24).
 *
 * Each test creates its own users, so password changes and session
 * expiry do not touch the seeded accounts other tests log in with.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, sql } from 'drizzle-orm';

import {
  startApp,
  stopApp,
  login,
  authGet,
  authPost,
  authDelete,
  getDb,
} from '../../test/api-helpers.js';
import { SEED_DEFAULT_PASSWORD, SEED_USERS } from '../../test/seedAssumptions.js';
import { pushSubscriptions, sessions } from '../db/schema.js';
import { deleteExpiredSessions } from '../repositories/session.js';

const PASSWORD = 'SecurePass2026!';
const NEW_PASSWORD = 'AnotherPass2027!';

let ownerToken: string;

beforeAll(async () => {
  await startApp();
  ownerToken = await login(SEED_USERS.owner.username, SEED_DEFAULT_PASSWORD);
});

afterAll(async () => {
  await stopApp();
});

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function createUser(): Promise<{ id: string; token: string }> {
  const username = `push_life_${uniqueSuffix()}`;
  const res = await authPost(ownerToken, '/api/users', {
    username,
    displayName: 'Push lifecycle user',
    password: PASSWORD,
    roles: ['office'],
  });
  expect(res.statusCode).toBeLessThan(300);
  const { id } = res.json() as { id: string };
  return { id, token: await login(username, PASSWORD) };
}

async function register(token: string, endpoint: string): Promise<void> {
  const res = await authPost(token, '/api/push-subscriptions', {
    endpoint,
    keys: { p256dh: 'p', auth: 'a' },
  });
  expect(res.statusCode).toBeLessThan(300);
}

function newEndpoint(label: string): string {
  return `https://push.test.example/lifecycle-${label}-${uniqueSuffix()}`;
}

/** Endpoints registered to `userId`, sorted. */
async function endpointsOf(userId: string): Promise<string[]> {
  const res = await getDb().execute(
    sql`SELECT endpoint FROM push_subscriptions WHERE user_id = ${userId} ORDER BY endpoint`,
  );
  return (res.rows as { endpoint: string }[]).map((r) => r.endpoint);
}

async function registrationId(endpoint: string): Promise<string> {
  const [row] = await getDb()
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, endpoint));
  return row!.id;
}

/** Every user holding `endpoint`. */
async function holdersOf(endpoint: string): Promise<string[]> {
  const res = await getDb().execute(
    sql`SELECT user_id FROM push_subscriptions WHERE endpoint = ${endpoint}`,
  );
  return (res.rows as { user_id: string }[]).map((r) => r.user_id);
}

describe('AC-656: a device belongs to the user who registered it last', () => {
  it('registering an endpoint another user holds moves it to the new user', async () => {
    const first = await createUser();
    const second = await createUser();
    const endpoint = newEndpoint('shared');

    await register(first.token, endpoint);
    await register(second.token, endpoint);

    expect(await holdersOf(endpoint)).toEqual([second.id]);
  });
});

describe("AC-654: no caller changes another user's registrations", () => {
  it('a registration that names another user is refused', async () => {
    const caller = await createUser();
    const other = await createUser();
    const endpoint = newEndpoint('named');

    const res = await authPost(caller.token, '/api/push-subscriptions', {
      endpoint,
      keys: { p256dh: 'p', auth: 'a' },
      userId: other.id,
    });

    expect(res.statusCode).toBe(422);
    expect(await holdersOf(endpoint)).toEqual([]);
  });

  it.each([
    [
      'address',
      async (token: string, endpoint: string) =>
        authPost(token, '/api/push-subscriptions/unsubscribe', { endpoint }),
    ],
    [
      'id',
      async (token: string, endpoint: string) =>
        authDelete(token, `/api/push-subscriptions/${await registrationId(endpoint)}`),
    ],
  ])("removing another user's device by its %s leaves it registered", async (_, remove) => {
    const holder = await createUser();
    const caller = await createUser();
    const endpoint = newEndpoint('held');
    await register(holder.token, endpoint);

    const res = await remove(caller.token, endpoint);
    expect(res.statusCode).toBe(204);

    expect(await holdersOf(endpoint)).toEqual([holder.id]);
  });

  it("naming another user's device when signing out leaves it registered", async () => {
    const holder = await createUser();
    const caller = await createUser();
    const endpoint = newEndpoint('signout');
    await register(holder.token, endpoint);

    const res = await authPost(caller.token, '/api/auth/logout', { pushEndpoint: endpoint });
    expect(res.statusCode).toBe(200);

    expect(await holdersOf(endpoint)).toEqual([holder.id]);
  });
});

it('AC-674: the registration the client sends registers the device for the user', async () => {
  const user = await createUser();
  const endpoint = newEndpoint('client');

  // The body `subscribeToPush` posts (PushSubscriptionControls.test.tsx pins it).
  const res = await authPost(user.token, '/api/push-subscriptions', {
    endpoint,
    keys: { p256dh: '-_8', auth: 'AQ' },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
  });

  expect(res.statusCode).toBe(201);
  expect(await holdersOf(endpoint)).toEqual([user.id]);
});

it("AC-657: deleting a user removes their devices' registrations", async () => {
  const user = await createUser();
  const devices = [newEndpoint('phone'), newEndpoint('desktop')];
  for (const device of devices) await register(user.token, device);

  const res = await authDelete(ownerToken, `/api/users/${user.id}`);
  expect(res.statusCode).toBeLessThan(300);

  for (const device of devices) expect(await holdersOf(device)).toEqual([]);
});

describe('AC-676: a self-service password change removes the other devices', () => {
  it("keeps the device the change was made on and removes the user's other devices", async () => {
    const user = await createUser();
    const current = newEndpoint('current');
    const other = newEndpoint('other');
    await register(user.token, current);
    await register(user.token, other);

    const res = await authPost(user.token, '/api/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      pushEndpoint: current,
    });
    expect(res.statusCode).toBe(200);

    expect(await endpointsOf(user.id)).toEqual([current]);
  });

  it("removes every device when the change is made on an unregistered device, no one else's", async () => {
    const user = await createUser();
    const bystander = await createUser();
    const bystanderDevice = newEndpoint('bystander');
    await register(user.token, newEndpoint('a'));
    await register(user.token, newEndpoint('b'));
    await register(bystander.token, bystanderDevice);

    const res = await authPost(user.token, '/api/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(200);

    expect(await endpointsOf(user.id)).toEqual([]);
    expect(await endpointsOf(bystander.id)).toEqual([bystanderDevice]);
  });

  it("leaves another user's device alone when the change names it", async () => {
    const user = await createUser();
    const bystander = await createUser();
    const bystanderDevices = [newEndpoint('bystander-a'), newEndpoint('bystander-b')].sort();
    await register(user.token, newEndpoint('own'));
    for (const device of bystanderDevices) await register(bystander.token, device);

    const res = await authPost(user.token, '/api/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      pushEndpoint: bystanderDevices[0],
    });
    expect(res.statusCode).toBe(200);

    expect(await endpointsOf(user.id)).toEqual([]);
    expect(await endpointsOf(bystander.id)).toEqual(bystanderDevices);
  });
});

describe("AC-678: an owner password reset removes all the user's devices", () => {
  it("removes every registration of the user and no one else's", async () => {
    const user = await createUser();
    const bystander = await createUser();
    const bystanderDevice = newEndpoint('bystander');
    await register(user.token, newEndpoint('phone'));
    await register(user.token, newEndpoint('desktop'));
    await register(bystander.token, bystanderDevice);

    const res = await authPost(ownerToken, `/api/users/${user.id}/reset-password`, {
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBeLessThan(300);

    expect(await endpointsOf(user.id)).toEqual([]);
    expect(await holdersOf(bystanderDevice)).toEqual([bystander.id]);
  });
});

describe('AC-655: signing out ends the registration of that device', () => {
  it("removes the named device and leaves the user's others", async () => {
    const user = await createUser();
    const here = newEndpoint('here');
    const elsewhere = newEndpoint('elsewhere');
    await register(user.token, here);
    await register(user.token, elsewhere);

    const res = await authPost(user.token, '/api/auth/logout', { pushEndpoint: here });
    expect(res.statusCode).toBe(200);

    expect(await endpointsOf(user.id)).toEqual([elsewhere]);
  });

  it('keeps the device registered and the session valid if one cannot be ended', async () => {
    const user = await createUser();
    const endpoint = newEndpoint('kept');
    await register(user.token, endpoint);
    await getDb().execute(
      sql.raw(`
        CREATE FUNCTION test_fail_push_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'forced registration delete failure'; END $$;
        CREATE TRIGGER test_fail_push_delete BEFORE DELETE ON push_subscriptions
        FOR EACH ROW WHEN (OLD.user_id = '${user.id}')
        EXECUTE FUNCTION test_fail_push_delete();
      `),
    );
    try {
      const res = await authPost(user.token, '/api/auth/logout', { pushEndpoint: endpoint });
      expect(res.statusCode).toBe(500);
    } finally {
      await getDb().execute(
        sql.raw(`
          DROP TRIGGER test_fail_push_delete ON push_subscriptions;
          DROP FUNCTION test_fail_push_delete();
        `),
      );
    }

    expect(await endpointsOf(user.id)).toEqual([endpoint]);
    expect((await authGet(user.token, '/api/auth/me')).statusCode).toBe(200);
  });
});

describe('AC-677: an expired session leaves the devices registered', () => {
  it('keeps the registrations after the session expires and the reaper removes it', async () => {
    const user = await createUser();
    const endpoint = newEndpoint('expiry');
    await register(user.token, endpoint);

    const db = getDb();
    await db.execute(
      sql`UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = ${user.id}`,
    );
    expect((await authGet(user.token, '/api/auth/me')).statusCode).toBe(401);
    await deleteExpiredSessions(db);
    expect(await db.$count(sessions, eq(sessions.userId, user.id))).toBe(0);

    expect(await endpointsOf(user.id)).toEqual([endpoint]);
  });
});

describe('AC-679: a device can tell whether it is registered for the signed-in user', () => {
  async function registered(token: string, endpoint: string): Promise<boolean> {
    const res = await authPost(token, '/api/push-subscriptions/status', { endpoint });
    expect(res.statusCode).toBe(200);
    return (res.json() as { registered: boolean }).registered;
  }

  it("answers yes for the caller's own device only", async () => {
    const holder = await createUser();
    const other = await createUser();
    const endpoint = newEndpoint('status');
    await register(holder.token, endpoint);

    expect(await registered(holder.token, endpoint)).toBe(true);
    expect(await registered(other.token, endpoint)).toBe(false);
    expect(await registered(holder.token, newEndpoint('unknown'))).toBe(false);
  });
});
