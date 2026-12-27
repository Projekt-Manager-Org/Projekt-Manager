import { expect, type APIRequestContext } from '@playwright/test';

/**
 * A project of the seed (`src/server/seed/business.ts`), which no parallel test
 * deletes. The first of the list may be one that `email-intake.spec.ts` is
 * about to delete.
 */
export async function seededProject(
  request: APIRequestContext,
): Promise<{ id: string; number: string }> {
  const res = await request.get('/api/projects');
  const { data } = (await res.json()) as { data: { id: string; number: string }[] };
  const project = data.find((p) => p.number.endsWith('-007'));
  expect(project, 'no seeded project with number ending in -007').toBeDefined();
  return project!;
}
