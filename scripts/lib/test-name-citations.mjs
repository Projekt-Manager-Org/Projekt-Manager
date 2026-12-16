#!/usr/bin/env node
//
// Prints `<file>:AC-<n>` for every AC ID, and `<file>:#<n>` for every
// issue, cited in the name of a test, describe or step — the first
// argument of a call rooted at `it`, `test` or `describe` (`test.step`,
// `test.describe.serial`, `describe.each(rows)(name)`), when it is a
// string or template literal.
// A template's `${…}` parts are not part of the name. A call with a
// modifier outside TEST_MODIFIERS — `skip`, `todo`, `fixme`, `only`, a
// hook — does not count: it is not a committed test that verifies the AC.
//
// Only a name ties an ID to the test that verifies it; a comment, an
// assertion message or an `it.each` row does not (#1210). Parsing, not
// grep, tells them apart: comments, multi-line names, JSX.
//
// Usage: node scripts/lib/test-name-citations.mjs <test file>...

import { readFileSync } from 'node:fs';
import ts from 'typescript';

const TEST_ROOTS = new Set(['it', 'test', 'describe']);
const TEST_MODIFIERS = new Set(['describe', 'step', 'each', 'serial', 'parallel']);
// An issue is a test's reason too (T-NEED); check-traceability.sh
// resolves only the AC IDs.
const CITATION = /\bAC-\d+\b|#\d+\b/g;

/** True for a callee that declares a test, describe or step: `test.describe.each(x)`. */
function isTestCall(callee) {
  let node = callee;
  while (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) {
    if (ts.isPropertyAccessExpression(node) && !TEST_MODIFIERS.has(node.name.text)) return false;
    node = node.expression;
  }
  return ts.isIdentifier(node) && TEST_ROOTS.has(node.text);
}

/** The literal text of a name argument, or undefined when it is not a literal. */
function nameText(arg) {
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  if (ts.isTemplateExpression(arg)) {
    return [arg.head.text, ...arg.templateSpans.map((span) => span.literal.text)].join(' ');
  }
  return undefined;
}

for (const file of process.argv.slice(2)) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const visit = (node) => {
    if (ts.isCallExpression(node) && isTestCall(node.expression)) {
      const name = node.arguments.length > 0 ? nameText(node.arguments[0]) : undefined;
      for (const [id] of name?.matchAll(CITATION) ?? []) console.log(`${file}:${id}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
