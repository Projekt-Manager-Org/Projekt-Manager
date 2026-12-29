/**
 * Object storage for scripts/export/verify-memory.sh: passes everything on to
 * the storage emulator, except downloads below `attachments/bulk/`, which all
 * get the same encrypted photo. Tens of thousands of objects would take longer
 * to upload than the export under test takes to run.
 *
 * Prints the photo's wrapped key (base64) as its first line; the script puts it
 * on every attachment row.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';

const { BINARY_AGE_RECIPIENT, PHOTO_BYTES } = process.env;

const dek = crypto.randomBytes(32);
const envelope = execFileSync('age', ['--recipient', BINARY_AGE_RECIPIENT], { input: dek });
const nonce = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce);
const length = Buffer.alloc(4);
length.writeUInt32BE(envelope.length);
// Format version 2 (src/domain/objectBody.ts).
const photo = Buffer.concat([
  length,
  envelope,
  nonce,
  cipher.update(crypto.randomBytes(Number(PHOTO_BYTES))),
  cipher.final(),
  cipher.getAuthTag(),
]);

http
  .createServer((request, response) => {
    if (request.method === 'GET' && request.url.includes('/attachments/bulk/')) {
      response.writeHead(200, { 'content-length': photo.length, etag: '"photo"' });
      response.end(photo);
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
