const INDENT = 2;

/** `value` as `JSON.stringify` indents it `depth` levels down. A string holds no raw line break. */
function indented(value: unknown, depth: number): string {
  return JSON.stringify(value, null, INDENT).replaceAll('\n', `\n${' '.repeat(INDENT * depth)}`);
}

/**
 * `JSON.stringify(value, null, 2)` in parts, one per element of a top-level
 * array: with a row per photo, the whole text does not fit in memory (#1548).
 */
export function* jsonParts(value: object): Generator<string> {
  let separator = '{\n';
  for (const [key, field] of Object.entries(value) as [string, unknown][]) {
    yield `${separator}  ${JSON.stringify(key)}: `;
    separator = ',\n';
    if (!Array.isArray(field) || field.length === 0) {
      yield indented(field, 1);
      continue;
    }
    let opening = '[';
    for (const element of field) {
      yield `${opening}\n    ${indented(element, 2)}`;
      opening = ',';
    }
    yield '\n  ]';
  }
  yield '\n}';
}
