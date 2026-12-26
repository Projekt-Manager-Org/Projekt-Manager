import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * The surfaces that list audit entries, in the running app: another user's
 * change appears in each while it is open. What they list, and how, is tested
 * below the browser (`src/ui/audit/__tests__`, `audit-list.test.ts`).
 */

test.use({ storageState: STORAGE_STATES.owner });

const LIVE_REFRESH_MS = 2_000;

type Project = { id: string };

const SURFACES: {
  name: string;
  open: (page: Page, project: Project) => Promise<Locator>;
  /** Whether it lists the entries of other projects too. */
  everyProject: boolean;
}[] = [
  {
    name: 'Aktivität view',
    open: async (page) => {
      await page.goto('/audit');
      await page.getByLabel('Alles anzeigen').check();
      return page.getByTestId('audit-list');
    },
    everyProject: true,
  },
  {
    name: 'activity dock',
    open: async (page) => {
      await page.goto('/kanban');
      await page.getByRole('button', { name: /^Aktivität/ }).click();
      return page.getByTestId('activity-dock-feed');
    },
    everyProject: true,
  },
  {
    name: 'project panel',
    open: async (page, project) => {
      await page.goto('/kanban');
      await page.getByTestId(`project-card-${project.id}`).click();
      return page.getByTestId('project-activity-feed');
    },
    everyProject: false,
  },
  {
    name: 'project page',
    open: async (page, project) => {
      await page.goto(`/projects/${project.id}`);
      return page.getByTestId('project-detail-activity-feed');
    },
    everyProject: false,
  },
];

test('AC-833: a change by another user appears in every open activity surface within 2 s', async ({
  page,
  browser,
}) => {
  const office = await browser.newContext({ storageState: STORAGE_STATES.office });
  try {
    const { data } = await json<{ data: { customerId: string }[] }>(
      page.request.get('/api/projects?limit=1'),
    );
    const createProject = (suffix: string) =>
      json<Project>(
        page.request.post('/api/projects', {
          data: {
            number: `AKT-${Date.now() % 1e9}-${suffix}`,
            title: `Aktivität ${suffix}`,
            customerId: data[0]!.customerId,
          },
        }),
      );
    const project = await createProject('P');
    const other = await createProject('Q');

    const { users } = await json<{ users: { id: string; roles: string[] }[] }>(
      page.request.get('/api/users?limit=200'),
    );
    const worker = users.find(({ roles }) => roles.includes('worker'))!.id;
    let assignedWorkerIds: string[] = [];

    for (const { name, open, everyProject } of SURFACES) {
      await test.step(name, async () => {
        const stream = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/events');
        const surface = await open(page, project);
        await stream;
        await expect(surface.getByTestId(/^activity-feed-row-/).first()).toBeVisible();

        const elsewhere = await change(office.request, other, { notes: name });
        // An entry about the project, but not of it (AC-631).
        assignedWorkerIds = assignedWorkerIds.length ? [] : [worker];
        const here = await change(office.request, project, { assignedWorkerIds });

        await expect(surface.getByTestId(here)).toBeVisible({ timeout: LIVE_REFRESH_MS });
        await expect(surface.getByTestId(elsewhere)).toHaveCount(everyProject ? 1 : 0);
      });
    }
  } finally {
    await office.close();
  }
});

/** Changes the project; returns the test id of the row of its entry. */
async function change(api: APIRequestContext, { id }: Project, data: object): Promise<string> {
  await json(api.patch(`/api/projects/${id}`, { data }));
  const entries = await json<{ data: { id: string }[] }>(
    api.get(`/api/audit?entityId=${id}&limit=1`),
  );
  return `activity-feed-row-${entries.data[0]!.id}`;
}

async function json<T>(answer: ReturnType<APIRequestContext['get']>): Promise<T> {
  const res = await answer;
  expect(res.ok(), `${res.url()} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}
