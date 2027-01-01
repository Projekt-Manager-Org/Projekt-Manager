/**
 * Object storage for scripts/export/verify-memory.sh: passes everything on to
 * the storage emulator, except downloads below `attachments/bulk/`, which get
 * the same encrypted small photo, large photo or video. Tens of thousands of
 * objects would take longer to upload than the export under test takes to run.
 *
 * Prints their wrapped key (base64) as its first line; the script puts it
 * on every attachment row.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';

const { BINARY_AGE_RECIPIENT, PHOTO_BYTES, LARGE_PHOTO_BYTES, VIDEO_BYTES } = process.env;

const dek = crypto.randomBytes(32);
const envelope = execFileSync('age', ['--recipient', BINARY_AGE_RECIPIENT], { input: dek });
const length = Buffer.alloc(4);
length.writeUInt32BE(envelope.length);
// Format version 2 (src/domain/objectBody.ts).
const encrypted = (bytes) => {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
  const content = cipher.update(crypto.randomBytes(Number(bytes)));
  return Buffer.concat([length, envelope, nonce, content, cipher.final(), cipher.getAuthTag()]);
};
const photo = encrypted(PHOTO_BYTES);
const largePhoto = encrypted(LARGE_PHOTO_BYTES);
const video = encrypted(VIDEO_BYTES);
const bodyOf = (url) => {
  if (url.includes('/bulk/video/')) return video;
  return url.includes('/bulk/photo/') ? largePhoto : photo;
};

http
  .createServer((request, response) => {
    if (request.method === 'GET' && request.url.includes('/attachments/bulk/')) {
      const body = bodyOf(request.url);
      response.writeHead(200, { 'content-length': body.length, etag: '"bulk"' });
      response.end(body);
      return;
    }
    const { method, url: path, headers } = request;
    const forwarded = http.request({ host: 'storage', port: 9000, method, path, headers }, (up) => {
      response.writeHead(up.statusCode, up.headers);
      up.pipe(response);
    });
    forwarded.on('error', () => response.destroy());
    request.pipe(forwarded);
  })
  .listen(9000, () => console.log(envelope.toString('base64')));
