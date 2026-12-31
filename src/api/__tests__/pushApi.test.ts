/**
 * #1589: the app and the reverse proxy log request URLs, and a device's push
 * endpoint must not reach a log.
 */

import { it, expect, vi, afterEach } from 'vitest';
import { pushApi } from '@/api/client';

afterEach(() => vi.unstubAllGlobals());

const ENDPOINT = 'https://push.example/this-device';

it.each<[string, string, () => Promise<unknown>]>([
  [
    'register',
    '/api/push-subscriptions',
    () => pushApi.subscribe({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }),
  ],
  ['remove', '/api/push-subscriptions/unsubscribe', () => pushApi.unsubscribeByEndpoint(ENDPOINT)],
  ['check', '/api/push-subscriptions/status', () => pushApi.registrationStatus(ENDPOINT)],
])('#1589: the request to %s a device names it in the body only', async (_, url, send) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);

  await send();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [sentUrl, init] = fetchMock.mock.calls[0]!;
  expect(sentUrl).toBe(url);
  expect(JSON.parse(String(init.body))).toMatchObject({ endpoint: ENDPOINT });
});
