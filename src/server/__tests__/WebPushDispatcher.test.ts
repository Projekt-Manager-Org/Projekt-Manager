/** WebPushDispatcher — the web push transport, with the `web-push` library mocked. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock web-push BEFORE importing the dispatcher so the dispatcher's
// module-level `import webpush from 'web-push'` picks up the mock.
vi.mock('web-push', async () => {
  const actual = await vi.importActual<typeof import('web-push')>('web-push');
  return {
    ...actual,
    default: {
      sendNotification: vi.fn(),
    },
    sendNotification: vi.fn(),
    // Keep WebPushError as the real class so `instanceof` checks work.
    WebPushError: actual.WebPushError,
  };
});

import webpush, { WebPushError } from 'web-push';
import { WebPushDispatcher } from '../services/WebPushDispatcher.js';

const mockSendNotification = vi.mocked(webpush.sendNotification);

const target = {
  id: 'sub-1',
  userId: 'user-1',
  endpoint: 'https://push.example.test/endpoint/abc',
  p256dh: 'p256-key',
  auth: 'auth-key',
};

// AC-648 / AC-649 — payload carries the user-facing strings the SW reads
// alongside the diagnostic eventClass / auditEntryId fields.
const payload = {
  title: 'Projekt-Statuswechsel vorwärts',
  body: '2026-002 Innenraumgestaltung Weber → Beauftragt',
  url: '/projects/project-1',
  eventClass: 'project.transition_forward',
  auditEntryId: null,
};

const dispatcher = new WebPushDispatcher({
  publicKey: 'pub',
  privateKey: 'priv',
  subject: 'mailto:admin@example.test',
});

describe('WebPushDispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // web-push resolves with a 2xx answer and rejects with any other.
  const answer = (statusCode: number) => async () => {
    if (statusCode < 300) return { statusCode, body: '', headers: {} };
    // Push services repeat the device address in their answer.
    throw new WebPushError('refused', statusCode, {}, `no: ${target.endpoint}`, target.endpoint);
  };

  it.each([
    ['201', answer(201), { status: 'ok' }],
    ['400', answer(400), { status: 'error', error: 'push service answered 400' }],
    ['403', answer(403), { status: 'error', error: 'push service answered 403' }],
    ['404', answer(404), { status: 'gone' }],
    ['410', answer(410), { status: 'gone' }],
    ['429', answer(429), { status: 'error', error: 'push service answered 429' }],
    ['500', answer(500), { status: 'error', error: 'push service answered 500' }],
    [
      'no answer',
      () => Promise.reject(new Error('connect ECONNREFUSED')),
      { status: 'error', error: 'connect ECONNREFUSED' },
    ],
  ])('AC-645: %s: tells an expired device from a failed push', async (_, send, result) => {
    mockSendNotification.mockImplementation(send);

    await expect(dispatcher.send(target, payload)).resolves.toEqual(result);
  });

  it('gives up on a push that web-push never settles', async () => {
    // web-push does this when the
    // connection breaks inside the response.
    vi.useFakeTimers();
    mockSendNotification.mockReturnValue(new Promise(() => {}));

    const sent = dispatcher.send(target, payload);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(sent).resolves.toEqual({
      status: 'error',
      error: 'no complete answer within 4000 ms',
    });
  });

  it('AC-859: the push service holds a push for an offline device for 2 hours', async () => {
    mockSendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    await dispatcher.send(target, payload);

    expect(mockSendNotification.mock.lastCall![2]).toMatchObject({ TTL: 7200 });
  });

  it('#1471: a push is urgent, so that a sleeping phone gets it at once', async () => {
    mockSendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    await dispatcher.send(target, payload);

    expect(mockSendNotification.mock.lastCall![2]).toMatchObject({ urgency: 'high' });
  });

  it('AC-645: hands over the payload, the keys of the device and those of the server', async () => {
    mockSendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    await dispatcher.send(target, payload);

    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    const [subArg, payloadArg, optsArg] = mockSendNotification.mock.calls[0]!;
    expect(subArg).toEqual({
      endpoint: target.endpoint,
      keys: { p256dh: target.p256dh, auth: target.auth },
    });
    expect(payloadArg).toBe(JSON.stringify(payload));
    expect(optsArg).toEqual(
      expect.objectContaining({
        timeout: expect.any(Number),
        vapidDetails: expect.objectContaining({
          subject: 'mailto:admin@example.test',
          publicKey: 'pub',
          privateKey: 'priv',
        }),
      }),
    );
  });
});
