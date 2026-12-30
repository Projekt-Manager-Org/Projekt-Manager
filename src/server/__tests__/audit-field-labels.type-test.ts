// Compile-time tests: a payload key without an entry in
// `auditFieldLabels.ts` would show its raw name (AC-186). No runtime: `tsc
// --noEmit` (CI typecheck) is the runner. Each `@ts-expect-error` fails the
// build if its line compiles; every other line fails it if it does not.

import type { Database } from '../db/connection.js';
import { mutate, type MutateContext } from '../services/mutate.js';

declare const db: Database;
declare const ctx: MutateContext;
declare const untyped: Record<string, unknown>;

const spec = { entityType: 'project', action: 'update' } as const;
const result = { entityId: 'p-1', value: null };

void mutate(db, ctx, {
  ...spec,
  run: async () => ({ ...result, before: {}, after: { notes: 'Leiter' } }),
});

void mutate(db, ctx, {
  ...spec,
  // @ts-expect-error — a key without a label.
  run: async () => ({ ...result, before: {}, after: { notes: 'Leiter', unlabelled: 1 } }),
});

void mutate(db, ctx, {
  ...spec,
  // @ts-expect-error — nor may an untyped record hide one.
  run: async () => ({ ...result, before: untyped, after: {} }),
});
