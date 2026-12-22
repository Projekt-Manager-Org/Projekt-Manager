import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProject, listAttachments, openProject } from './attachment-helpers';
import { expectByteText } from './byte-format';
import { STORAGE_STATES } from './storage-states';

/**
 * AC-833 for attachments and the storage totals: the office keeps views open
 * and never reloads them, while a worker uploads a file, the owner deletes it
 * and restores it from the Papierkorb.
 *
 * Runs under `chromium-mutating`: uploads persist rows and objects.
 */

const JPG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sample.jpg');
/** AC-833: every open view shows the change within 2 seconds. */
const LIVE = { timeout: 2_000 };

interface Actors {
  office: Page;
  /** A second view of the office's, open at the same time. */
  office2: Page;
  worker: Page;
  owner: APIRequestContext;
  /** Assigned to the worker. */
  projectId: string;
}

const actors = test.extend<{ actors: Actors }>({
  actors: async ({ browser }, use) => {
    const [office, worker, owner] = await Promise.all(
      [STORAGE_STATES.office, STORAGE_STATES.worker, STORAGE_STATES.owner].map((storageState) =>
        browser.newContext({ storageState }),
      ),
    );
    const me = (await (await worker!.request.get('/api/auth/me')).json()) as {
      user: { id: string };
    };
    await use({
      office: await office!.newPage(),
      office2: await office!.newPage(),
      worker: await worker!.newPage(),
      owner: owner!.request,
      projectId: await createProject(owner!.request, 'Live', [me.user.id]),
    });
    await Promise.all([office, worker, owner].map((context) => context!.close()));
  },
});

/** Resolves once the server lists the file as uploaded. */
async function uploaded({ owner, projectId }: Actors): Promise<string> {
  await expect
    .poll(async () => (await listAttachments(owner, projectId)).map((a) => a.status), {
      timeout: 15_000,
      intervals: [100],
    })
    .toEqual(['ready']);
  return (await listAttachments(owner, projectId))[0]!.id;
}

async function remove({ owner, projectId }: Actors, id: string): Promise<void> {
  const res = await owner.delete(`/api/projects/${projectId}/attachments/${id}`);
  expect(res.ok(), await res.text()).toBe(true);
}

async function restore({ owner, projectId }: Actors, id: string): Promise<void> {
  const res = await owner.post(`/api/projects/${projectId}/attachments/${id}/restore`);
  expect(res.ok(), await res.text()).toBe(true);
}

actors(
  'AC-833: open attachment lists and Papierkorb show an upload, a deletion and a restore within 2 s',
  async ({ actors }) => {
    const { office, office2, worker, projectId } = actors;
    await openProject(office, projectId);
    await openProject(office2, projectId);
    await office2.getByTestId('attachment-tab-papierkorb').click();
    await expect(office2.getByTestId('papierkorb-empty')).toBeVisible();
    await openProject(worker, projectId);

    await worker.getByTestId('attachment-photo-input').setInputFiles(JPG);
    const id = await uploaded(actors);
    const photo = office.getByTestId(`photo-thumb-${id}`);
    const trashed = office2.getByTestId(`papierkorb-row-${id}`);
    await expect(photo).toBeVisible(LIVE);

    await remove(actors, id);
    await Promise.all([expect(photo).toHaveCount(0, LIVE), expect(trashed).toBeVisible(LIVE)]);

    await restore(actors, id);
    await Promise.all([expect(photo).toBeVisible(LIVE), expect(trashed).toHaveCount(0, LIVE)]);
  },
);

actors(
  'AC-833: open storage totals show an upload, a deletion and a restore within 2 s',
  async ({ actors }) => {
    const { office, office2, worker, projectId, owner } = actors;
    // The Daten view shows both totals; the footer shows the visible one in every view.
    await office.goto('/daten');
    await office2.goto('/kanban');
    const row = office.getByTestId('daten-storage-row');
    const footers = [office, office2].map((page) => page.getByTestId('storage-usage-badge-value'));
    await openProject(worker, projectId);

    interface Totals {
      ready: { plaintext: number };
      hidden: { plaintext: number };
    }
    const stored = async () => (await (await owner.get('/api/storage-usage')).json()) as Totals;
    const expectShown = async ({ ready, hidden }: Totals) => {
      await expect(async () => {
        const text = async (id: string) =>
          (await row.getByTestId(id).innerText()).replace(/^[^:]*:\s*/, '');
        expectByteText(await text('daten-storage-row-sichtbar'), ready.plaintext);
        expectByteText(await text('daten-storage-row-papierkorb'), hidden.plaintext);
        for (const footer of footers) expectByteText(await footer.innerText(), ready.plaintext);
      }).toPass({ ...LIVE, intervals: [50] });
    };
    let totals = await stored();
    await expect(row).toBeVisible();
    await expectShown(totals);

    /** Checks the views against totals that did change, by the size of the file. */
    const size = 900_000;
    const expectChange = async (ready: number, hidden: number) => {
      const now = await stored();
      expect(now.ready.plaintext - totals.ready.plaintext).toBe(ready);
      expect(now.hidden.plaintext - totals.hidden.plaintext).toBe(hidden);
      await expectShown(now);
      totals = now;
    };

    await worker.getByTestId('attachment-binary-input').setInputFiles({
      name: 'plan.pdf',
      mimeType: 'application/pdf',
      buffer: crypto.randomBytes(size),
    });
    const id = await uploaded(actors);
    await expectChange(size, 0);

    await remove(actors, id);
    await expectChange(-size, size);

    await restore(actors, id);
    await expectChange(size, -size);
  },
);
