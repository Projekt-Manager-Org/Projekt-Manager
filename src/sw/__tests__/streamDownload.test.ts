/**
 * Page half of a streamed download — a handover the Service Worker does
 * not accept must fail, so the caller shows its message (AC-807), and
 * must leave nothing running (#1307): no keep-alive, no iframe, the
 * archive stream unlocked for the caller to cancel.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveStreamAsDownload } from '@/sw/streamDownload';

function stubController(postMessage: (message: unknown) => void): void {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { controller: { postMessage } },
  });
}

const archive = () => new ReadableStream<Uint8Array>({ pull() {} });

describe('stream download handover (AC-807)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    document.body.replaceChildren();
  });

  it('fails when the Service Worker never acknowledges, leaving nothing running', async () => {
    const posted: unknown[] = [];
    stubController((message) => posted.push(message));
    const stream = archive();

    const saving = saveStreamAsDownload(stream, 'P.zip');
    const outcome = expect(saving).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;

    expect(posted).toHaveLength(1);
    expect(stream.locked).toBe(false);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('fails when the handover cannot be posted, leaving nothing running', async () => {
    let posts = 0;
    stubController(() => {
      posts += 1;
      throw new DOMException('ReadableStream could not be cloned.', 'DataCloneError');
    });
    const stream = archive();

    await expect(saveStreamAsDownload(stream, 'P.zip')).rejects.toThrow(/cloned/);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(posts).toBe(1);
    expect(stream.locked).toBe(false);
    expect(document.querySelector('iframe')).toBeNull();
  });
});
