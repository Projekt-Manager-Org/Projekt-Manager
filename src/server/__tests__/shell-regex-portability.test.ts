/**
 * Shell scripts run under glibc (dev, CI host, VPS host) and musl (the
 * Alpine images: `load-binary-key` runs inside the app container). POSIX
 * guarantees a regex bound `{n}` only up to RE_DUP_MAX = 255; musl stops
 * there, so a longer bound fails as "invalid regular expression" in the
 * image while every glibc run passes (#1240: the post-quantum recipient's
 * 1952 characters). Check such lengths with `${#var}` instead.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const POSIX_RE_DUP_MAX = 255;

function shellScripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe('shell regexes stay within the POSIX repetition bound', () => {
  it(`no script uses a regex bound above ${POSIX_RE_DUP_MAX}`, () => {
    const offenders = ['scripts', 'docker', '.github']
      .flatMap((dir) => shellScripts(path.join(repoRoot, dir)))
      .flatMap((file) =>
        readFileSync(file, 'utf8')
          .split('\n')
          .flatMap((line, i) =>
            [...line.matchAll(/\{(\d+)(?:,(\d*))?\}/g)]
              .filter((m) => Math.max(Number(m[1]), Number(m[2] || 0)) > POSIX_RE_DUP_MAX)
              .map(() => `${path.relative(repoRoot, file)}:${i + 1}`),
          ),
      );
    expect(offenders).toEqual([]);
  });
});
