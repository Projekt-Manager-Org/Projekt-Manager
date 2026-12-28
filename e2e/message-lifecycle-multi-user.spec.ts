import { test, expect } from '@playwright/test';
import { createProject, openProject } from './attachment-helpers';
import { STORAGE_STATES } from './storage-states';

/** AC-833: every open view shows the change within 2 seconds. */
const LIVE = { timeout: 2_000 };

test('AC-833: a message a worker writes shows on the open page of the office within 2 s', async ({
  browser,
}) => {
  const [owner, office, worker] = await Promise.all(
    [STORAGE_STATES.owner, STORAGE_STATES.office, STORAGE_STATES.worker].map((storageState) =>
      browser.newContext({ storageState }),
    ),
  );
  const { user } = (await (await worker!.request.get('/api/auth/me')).json()) as {
    user: { id: string };
  };
  const projectId = await createProject(owner!.request, 'Nachrichten', [user.id]);
  const officePage = await office!.newPage();
  const workerPage = await worker!.newPage();
  await openProject(officePage, projectId);
  await openProject(workerPage, projectId);
  const shown = officePage.getByRole('region', { name: 'Nachrichten' }).getByRole('listitem');
  await expect(officePage.getByText('Noch keine Nachrichten')).toBeVisible();

  const input = workerPage.getByRole('textbox', { name: 'Nachricht schreiben' });
  await input.fill('Gerüst steht.');
  await input.press('Enter');
  await input.pressSequentially('Nordseite ist noch feucht.');
  const stored = workerPage.waitForResponse((r) => r.request().method() === 'POST');
  await workerPage.getByRole('button', { name: 'Senden' }).click();
  expect((await stored).status()).toBe(201);

  await expect(shown).toHaveText(/Gerüst steht\.\nNordseite ist noch feucht\.$/, {
    ...LIVE,
    useInnerText: true,
  });

  await Promise.all([owner, office, worker].map((context) => context!.close()));
});
