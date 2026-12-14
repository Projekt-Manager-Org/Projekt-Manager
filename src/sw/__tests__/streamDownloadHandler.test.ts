/**
 * Service Worker download route — the page hands over the archive
 * stream; the SW serves it once, as a file download, so the browser
 * writes it to disk as it arrives (AC-804) and fails the download when
 * the stream fails (AC-806).
 *
 * Pure-handler scope, as `sw-decrypt.test.ts`: the handlers run outside
 * a real Service Worker lifecycle.
 */

import { describe, it, expect } from 'vitest';
import { acceptStreamDownload, handleStreamDownloadRequest } from '@/sw/streamDownloadHandler';
import { streamDownloadUrl } from '@/sw/streamDownloadUrl';

const request = (id: string) => new Request(new URL(streamDownloadUrl(id), 'http://localhost'));

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

describe('stream download route (AC-804)', () => {
  it('serves a handed-over stream once, as a download under its file name', async () => {
    acceptStreamDownload({
      id: 'dl-1',
      fileName: 'P-2026-042_Küche.zip',
      stream: streamOf(new Uint8Array([1, 2]), new Uint8Array([3])),
    });

    const response = handleStreamDownloadRequest(request('dl-1'));

    expect(response.status).toBe(200);
    const disposition = response.headers.get('Content-Disposition') ?? '';
    expect(disposition.split(';')[0]).toBe('attachment');
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] ?? '';
    expect(decodeURIComponent(encoded)).toBe('P-2026-042_Küche.zip');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(handleStreamDownloadRequest(request('dl-1')).status).toBe(404);
  });

  it('answers 404 for an id it was never handed', () => {
    expect(handleStreamDownloadRequest(request('never-registered')).status).toBe(404);
  });
});

describe('stream download route — failure (AC-806)', () => {
  it('fails the download body when the handed-over stream fails', async () => {
    acceptStreamDownload({
      id: 'dl-2',
      fileName: 'x.zip',
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          controller.error(new Error('decrypt failed'));
        },
      }),
    });

    const response = handleStreamDownloadRequest(request('dl-2'));

    await expect(response.arrayBuffer()).rejects.toThrow();
  });
});
