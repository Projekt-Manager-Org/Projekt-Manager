/**
 * The browser's part in scripts/export/verify-memory.sh: signs in, runs one
 * export over HTTP and downloads its archive to `/out/export.zip`. Exits
 * non-zero unless the archive holds every photo.
 */

import { createWriteStream } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const { APP_URL, ADMIN_USERNAME, ADMIN_PASSWORD, PHOTOS, TIMEOUT_SECONDS } = process.env;
const deadline = Date.now() + Number(TIMEOUT_SECONDS) * 1000;

async function request(path, init = {}) {
  const response = await fetch(`${APP_URL}${path}`, init);
  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${await response.text()}`);
  }
  return response;
}

const login = await request('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD }),
});
const headers = { cookie: login.headers.getSetCookie()[0].split(';')[0] };

let job = await (await request('/api/export-jobs', { method: 'POST', headers })).json();
for (let polls = 1; job.status === 'pending' || job.status === 'running'; polls++) {
  if (Date.now() > deadline)
    throw new Error(`export still ${job.status} after ${TIMEOUT_SECONDS}s`);
  await sleep(2000);
  // A refused connection here is the app gone: the defect of #1548.
  job = await (await request(`/api/export-jobs/${job.id}`, { headers })).json();
  if (polls % 15 === 0) console.log(`${job.filesDone} / ${job.filesTotal} files`);
}

const { status, errorDetail, filesDone, missingFiles } = job;
if (status !== 'ready' || filesDone !== Number(PHOTOS) || missingFiles.length > 0) {
  const missing = missingFiles?.length;
  throw new Error(`export ended as ${JSON.stringify({ status, errorDetail, filesDone, missing })}`);
}
const archive = await request(`/api/export-jobs/${job.id}/download`, { headers });
await pipeline(Readable.fromWeb(archive.body), createWriteStream('/out/export.zip'));
console.log(`export ready with ${filesDone} files`);
