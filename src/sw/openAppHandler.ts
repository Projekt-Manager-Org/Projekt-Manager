/**
 * Opening the app while the server does not deliver its page (AC-975).
 *
 * The browser keeps the Service Worker on the device, so it can answer instead.
 * Without the VPN the request is not refused, it hangs for minutes: hence the
 * time limit.
 */

/// <reference lib="webworker" />

import { BRANDING } from '@/config/brandingConfig';
import { SERVER_UNREACHABLE } from '@/config/serverUnreachable';

const ANSWER_LIMIT_MS = 5_000;

/**
 * `sandbox` keeps the page from counting as an open app, which would be sent the
 * push a user opens meanwhile, and lose it (AC-652). No script runs despite
 * `allow-scripts`: a sandboxed page reloads by itself only with it.
 */
const PAGE_POLICY = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'";

export async function handleOpenApp(request: Request): Promise<Response> {
  const answer = await answerWithinLimit(request);
  if (answer && answer.status < 500) return answer;
  return new Response(unreachablePage(answer !== null), {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_POLICY,
    },
  });
}

async function answerWithinLimit(request: Request): Promise<Response | null> {
  const attempt = new AbortController();
  // Not `AbortSignal.timeout`, which would also cut off an answer still arriving.
  const limit = setTimeout(() => attempt.abort(), ANSWER_LIMIT_MS);
  try {
    return await fetch(request, { signal: attempt.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(limit);
  }
}

/** Loads the same address again after a pause, which opens the app once the server answers. */
function unreachablePage(answered: boolean): string {
  const noAnswer = navigator.onLine ? SERVER_UNREACHABLE.askForVpn : SERVER_UNREACHABLE.noInternet;
  return `<!doctype html>
<html lang="de">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="refresh" content="${SERVER_UNREACHABLE.nextTryAfterSeconds}" />
    <title>${BRANDING.appName}</title>
    <style>
      :root { color-scheme: light dark; }
      body {
        box-sizing: border-box;
        min-height: 100vh;
        margin: 0;
        padding: 20px;
        display: grid;
        place-content: center;
        text-align: center;
        font: 1rem/1.5 system-ui, sans-serif;
      }
      h1 { font-size: 1.25rem; }
    </style>
  </head>
  <body>
    <h1>${SERVER_UNREACHABLE.message}</h1>
    ${answered ? '' : `<p>${noAnswer}</p>`}
    <p>${SERVER_UNREACHABLE.opensByItself}</p>
  </body>
</html>`;
}
