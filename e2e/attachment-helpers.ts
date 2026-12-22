import { expect, type APIRequestContext, type Page } from '@playwright/test';

/** Creates a project of its own for a test, with a new customer; returns its id. */
export async function createProject(
  request: APIRequestContext,
  title: string,
  assignedWorkerIds: string[] = [],
): Promise<string> {
  const stamp = Date.now() % 1_000_000_000;
  const customer = await request.post('/api/customers', { data: { name: `Kunde ${stamp}` } });
  expect(customer.status(), await customer.text()).toBe(201);
  const { id: customerId } = (await customer.json()) as { id: string };
  const project = await request.post('/api/projects', {
    data: { number: `AT-${stamp}`, title, customerId, assignedWorkerIds },
  });
  expect(project.status(), await project.text()).toBe(201);
  return ((await project.json()) as { id: string }).id;
}

/** Opens the project page and waits for the Service Worker, which delivers attachments. */
export async function openProject(page: Page, projectId: string): Promise<void> {
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByTestId('project-detail-page')).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

export interface ListedAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  label: string;
  status: string;
}

export async function listAttachments(
  request: APIRequestContext,
  projectId: string,
): Promise<ListedAttachment[]> {
  const res = await request.get(`/api/projects/${projectId}/attachments`);
  expect(res.ok(), `GET attachments returned ${res.status()}`).toBe(true);
  return ((await res.json()) as { data: ListedAttachment[] }).data;
}
