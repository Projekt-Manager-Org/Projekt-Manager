/**
 * AC-755: a failed request comes with a German message. All JSON requests go
 * through `apiCall`; uploads and downloads have their own error handling. That a
 * dialog shows the message is tested in `src/ui/__tests__/dialogs.test.tsx`.
 */

import { it, expect, vi, afterEach } from 'vitest';
import { apiCall } from '@/api/client';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

it.each<{ failure: string; answer: () => Promise<Response>; message: string }>([
  {
    failure: 'no connection',
    answer: () => Promise.reject(new TypeError('Failed to fetch')),
    message: 'Netzwerkfehler. Bitte Verbindung überprüfen.',
  },
  {
    failure: 'a refusal with its own message',
    answer: json(409, { code: 'CONFLICT', message: 'Nummer bereits vergeben.' }),
    message: 'Nummer bereits vergeben.',
  },
  {
    failure: 'a rate limit without a message',
    answer: json(429, { code: 'RATE_LIMITED' }),
    message: 'Zu viele Anfragen. Bitte später erneut versuchen.',
  },
  {
    failure: 'an error page of the reverse proxy',
    answer: () => Promise.resolve(new Response('<h1>Bad Gateway</h1>', { status: 502 })),
    message: 'Ein interner Fehler ist aufgetreten.',
  },
  {
    failure: 'a success that cannot be read',
    answer: () => Promise.resolve(new Response('<html>', { status: 200 })),
    message: 'Server-Antwort ungültig. Bitte erneut versuchen.',
  },
])('AC-755: $failure is reported in German', async ({ answer, message }) => {
  vi.stubGlobal('fetch', vi.fn(answer));

  const result = await apiCall('/api/projects', { method: 'POST', body: {} });

  expect(result).toMatchObject({ ok: false, error: { message } });
});
