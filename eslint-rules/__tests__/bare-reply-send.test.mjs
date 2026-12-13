// A bare `reply.send(…);` statement is banned in server code (#1302): in an
// async hook it lets Fastify carry on to the route handler. Two config
// blocks carry the selector; the route-registration ban they share the rule
// with is pinned by scripts/__tests__/check-route-registration.test.sh.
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
  return result.messages.filter((m) => m.ruleId === RULE && m.message.includes('#1302'));
}

const HOOK = (body) =>
  `import type { FastifyReply } from 'fastify';\nexport async function gate(reply: FastifyReply) {\n  ${body}\n}\n`;

describe('#1302: a bare reply.send() statement fails lint in server code', () => {
  it.each([
    ['middleware', 'src/server/middleware/__fixture__.ts'],
    ['a route', 'src/server/routes/__fixture__.ts'],
    ['the app factory', 'src/server/app.ts'],
  ])('in %s', async (_where, file) => {
    expect(await hits(HOOK('reply.code(401).send({});'), file)).toHaveLength(1);
    expect(await hits(HOOK("reply.redirect('/');"), file)).toHaveLength(1);
  });

  it('allows a returned or awaited reply', async () => {
    const file = 'src/server/routes/__fixture__.ts';
    expect(await hits(HOOK('return reply.code(401).send({});'), file)).toHaveLength(0);
    expect(await hits(HOOK('await reply.send({});'), file)).toHaveLength(0);
  });
});
