import { test, expect } from '@playwright/test';
import { createProject, openProject } from './attachment-helpers';
import { STORAGE_STATES } from './storage-states';

/** AC-833: every open view shows the change within 2 seconds. */
const LIVE = { timeout: 2_000 };

test('AC-833: a mark shows on an open board, and goes once the user views the project on another device', async ({
  browser,
}) => {
  const [owner, desktop, laptop] = await Promise.all(
    [STORAGE_STATES.owner, STORAGE_STATES.office, STORAGE_STATES.office].map((storageState) =>
      browser.newContext({ storageState }),
    ),
  );
  const projectId = await createProject(owner!.request, 'Ungelesen');
  const board = await desktop!.newPage();
  await board.goto('/kanban');
  const card = board.getByTestId(`project-card-${projectId}`);
  await expect(card).toBeVisible();
  const mark = card.getByText('Neu', { exact: true });
  await expect(mark).toBeHidden();

  const url = `/api/projects/${projectId}/messages`;
  expect((await owner!.request.post(url, { data: { text: 'Gerüst steht.' } })).status()).toBe(201);
  await expect(mark).toBeVisible(LIVE);

  const viewed = await laptop!.newPage();
  await openProject(viewed, projectId);
  await expect(mark).toBeHidden(LIVE);

  await Promise.all([owner, desktop, laptop].map((context) => context!.close()));
});
