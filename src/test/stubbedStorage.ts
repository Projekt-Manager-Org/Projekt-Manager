/**
 * Object storage for component tests. An upload sends its content by
 * XMLHttpRequest; jsdom's would really connect.
 */

import { vi } from 'vitest';

/** Answers one PUT; a rejection is a lost connection. `aborted` fires when the app gives it up. */
export type StoragePut = (
  url: string,
  body: Blob,
  reportSent: (bytes: number) => void,
  aborted: AbortSignal,
) => Promise<Response>;

export function stubStorage(put: StoragePut): void {
  vi.stubGlobal(
    'XMLHttpRequest',
    class extends EventTarget {
      upload = new EventTarget();
      status = 0;
      private url = '';
      private ended = false;
      private aborter = new AbortController();

      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      send(body: Blob) {
        const reportSent = (loaded: number) => {
          if (this.ended) return;
          this.upload.dispatchEvent(Object.assign(new Event('progress'), { loaded }));
        };
        put(this.url, body, reportSent, this.aborter.signal).then(
          (answer) => this.end('load', answer.status),
          () => this.end('error'),
        );
      }
      abort() {
        this.aborter.abort();
        this.end('abort');
      }
      private end(type: 'load' | 'error' | 'abort', status = 0) {
        if (this.ended) return;
        this.ended = true;
        this.status = status;
        this.dispatchEvent(new Event(type));
      }
    },
  );
}
