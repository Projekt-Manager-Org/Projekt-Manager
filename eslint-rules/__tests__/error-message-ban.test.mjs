// Server code turns an error into text through `formatErrorChain` only
// (#1421): reading `.message` drops the reason, which Drizzle keeps on
// `cause`. Two config blocks carry the selector.
//
// Linted through the repository's own config, so a mistyped glob or an
// extra `ignores:` entry fails here rather than opening silently.

import path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');
const RULE = 'no-restricted-syntax';
const eslint = new ESLint({ cwd: ROOT });

async function hits(code, file) {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  // A parse failure or an ignored file reports no rule hits either.
  expect(result.messages.filter((m) => m.ruleId === null)).toEqual([]);
  return result.messages.filter((m) => m.ruleId === RULE && m.message.includes('#1421'));
}

const SERVICE = 'src/server/services/__fixture__.ts';
const CAUGHT = (body, name = 'err') =>
  `export function f(run: () => void, log: (s: string) => void) {\n  try {\n    run();\n  } catch (${name}) {\n    ${body}\n  }\n}\n`;

describe('#1421: reading .message off an error fails lint in server code', () => {
  it.each([
    ['a service', SERVICE],
    ['a scheduler', 'src/server/__fixture__.ts'],
    ['a route', 'src/server/routes/__fixture__.ts'],
    ['the app factory', 'src/server/app.ts'],
  ])('in %s', async (_where, file) => {
    const code = CAUGHT('log(err instanceof Error ? err.message : String(err));');
    expect(await hits(code, file)).toHaveLength(1);
  });

  it.each([
    ['e', 'log((e as Error).message);'],
    ['err', 'log(err!.message);'],
    ['error', 'log(`failed: ${error.message}`);'],
    ['innerErr', 'if (innerErr instanceof Error) log(innerErr.message);'],
  ])('whatever the form, for a variable named %s', async (name, body) => {
    expect(await hits(CAUGHT(body, name), SERVICE)).toHaveLength(1);
  });

  it('allows the message of a typed error, which is written for the user', async () => {
    const code = `class Refused extends Error {}\n${CAUGHT('if (err instanceof Refused) log(err.message);')}`;
    expect(await hits(code, SERVICE)).toHaveLength(0);
  });
});
