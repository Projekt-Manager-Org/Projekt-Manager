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

test('#1584: a long list of messages scrolls inside, and shows the newest', async ({ browser }) => {
  const [owner, office] = await Promise.all(
    [STORAGE_STATES.owner, STORAGE_STATES.office].map((storageState) =>
      browser.newContext({ storageState, viewport: { width: 1366, height: 768 } }),
    ),
  );
  const projectId = await createProject(owner!.request, 'Viele Nachrichten');
  const colleagueSends = async (text: string) => {
    const url = `/api/projects/${projectId}/messages`;
    expect((await owner!.request.post(url, { data: { text } })).status()).toBe(201);
  };
  for (let i = 1; i <= 30; i++) await colleagueSends(`Nachricht ${i}.`);
  const page = await office!.newPage();
  await openProject(page, projectId);
  const region = page.getByRole('region', { name: 'Nachrichten' });
  const shown = (text: string) => region.getByText(text, { exact: true });

  const input = page.getByRole('textbox', { name: 'Nachricht schreiben' });
  // The page itself scrolls too: this brings the end of the list into the window.
  await expect(shown('Nachricht 30.')).toBeAttached();
  await input.scrollIntoViewIfNeeded();
  await expect(shown('Nachricht 30.')).toBeInViewport();
  await expect(shown('Nachricht 1.')).not.toBeInViewport();
  // Half the window for the list; its heading and the input take less than the rest.
  expect((await region.boundingBox())!.height).toBeLessThan(768 * 0.75);

  await colleagueSends('Nachricht 31.');
  await expect(shown('Nachricht 31.')).toBeInViewport(LIVE);

  // Scrolled up to read, the user stays there until they send a message.
  await shown('Nachricht 1.').scrollIntoViewIfNeeded();
  await colleagueSends('Nachricht 32.');
  await expect(shown('Nachricht 32.')).toBeAttached(LIVE);
  await expect(shown('Nachricht 1.')).toBeInViewport();
  await input.fill('Gelesen.');
  await page.getByRole('button', { name: 'Senden' }).click();
  await expect(shown('Gelesen.')).toBeInViewport();

  await Promise.all([owner, office].map((context) => context!.close()));
});
