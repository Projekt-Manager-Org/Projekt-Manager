/**
 * Service Worker download route: the browser reads the archive stream the page
 * handed over, and fails the download when the stream fails (AC-806). That it
 * saves the archive (AC-804) is `e2e/attachment-zip.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import { acceptStreamDownload, handleStreamDownloadRequest } from '@/sw/streamDownloadHandler';
import { streamDownloadUrl } from '@/sw/streamDownloadUrl';

const request = (id: string) => new Request(new URL(streamDownloadUrl(id), 'http://localhost'));

describe('stream download route', () => {
  it('AC-806: fails the download body when the handed-over stream fails', async () => {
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
