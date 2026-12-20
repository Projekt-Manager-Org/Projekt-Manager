import {
  test,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { STORAGE_STATES } from './storage-states';

/**
 * AC-277 — multi-user project-lifecycle invalidation over the SSE channel.
 *
 * Two actors on the same install: an office session (the always-open
 * observer, parked on the Project Management list with the Kanban surface
 * reachable via tab toggle) and a one-shot owner-authenticated request
 * context that drives every mutation. Each named action is issued from a
 * session distinct from the office observer:
 *
 *   1. Owner edits a project's planned dates.
 *   2. Owner edits an assigned-worker set.
 *   3. Owner edits a customer while the office has its project open.
 *
 * The client has one refetch path: every `project_changed` frame refetches
 * both project stores (`src/state/projectSseSubscription.ts`), whatever the
 * mutation. That each mutation emits the frame is pinned server-side
 * (`src/server/__tests__/project-changed-events.test.ts`), so these arms
 * cover the browser side once per store and for the clauses AC-277 names:
 * a project field (dates), its assigned workers, its customer.
 *
 * Why no worker actor: workers do not hold `project:update`,
 * `project:dates` or `customer:write` per the permission matrix in
 * `src/config/permissions.ts` (mirrored in api.md §14.3). None of
 * the project mutations are worker-reachable, so a worker
 * session adds no value here. Contrast with storage usage (`storage-usage-multi-user.spec.ts`),
 * where workers DO hold `attachment:write` / `attachment:hide` and a
 * worker arm is meaningful.
 *
 * After each mutation the office session's project-list surfaces
 * (Project Management view per ui/management.md §8.8, Kanban per
 * ui/workflow-views.md §8.2, Calendar per ui/workflow-views.md §8.3)
 * must reflect the change within 2 seconds with NO manual refresh —
 * driven by the `project_changed` event over `/api/events`
 * (ADR-0025) and the project store's SSE refresh trigger that
 * re-issues the project reads.
 *
 * This is the value test the realtime channel exists to deliver for
 * project lifecycle — the always-open-observer gap that mount +
 * `visibilitychange` + post-mutation refresh alone leave open
 * (ADR-0025), parity with `storage-usage-multi-user.spec.ts`.
 *
 * Topology:
 *   - One long-lived browser context: office (observer).
 *   - Per-test-arm one-shot owner request context for the owner
 *     mutations — a request context is the cheapest way to issue an
 *     authenticated mutation from a session distinct from the office
 *     tab. The OFFICE browser session does NOT initiate any mutation;
 *     it must observe the resulting SSE frame.
 *
 * The 2-second propagation poll is the contractual gate: a polling
 * assertion fails fast on success and surfaces a clean error on timeout,
 * so a regression to a no-op SSE channel surfaces here as a 2 s timeout
 * failure rather than a silent slow path.
 *
 * Runs under `chromium-mutating` (project rows mutate the shared DB).
 * The `MUTATING_TESTS` regex in `playwright.config.ts` is updated to
 * match this filename.
 */

/**
 * AC-277 budget — every project-list surface mirrors the same project
 * store, so the same window applies to whichever surface the assertion
 * picks.
 */
const SSE_PROPAGATION_TIMEOUT_MS = 2_000;

/**
 * Resolve a seeded project's id by its number suffix via the owner's
 * `/api/projects?search=...` endpoint. Faster + deterministic than
 * scanning the office DOM for a row testid (rows don't carry the
 * project id in the existing ProjectManagement.tsx).
 */
async function resolveProjectIdBySuffix(
  ownerRequest: APIRequestContext,
  suffix: string,
): Promise<{ id: string; number: string; title: string }> {
  // Year prefix is `now.getFullYear()` per `buildBusinessEnvelope` —
  // search by the suffix substring rather than reconstructing the prefix
  // (the seed runs against `new Date()` at setup time, not the test
  // process's clock).
  const resp = await ownerRequest.get(`/api/projects?search=${encodeURIComponent(`-${suffix}`)}`);
  expect(resp.ok(), `project search failed: ${resp.status()} ${await resp.text()}`).toBe(true);
  const body = (await resp.json()) as {
    data: Array<{ id: string; number: string; title: string }>;
  };
  const match = body.data.find((p) => p.number.endsWith(`-${suffix}`));
  if (!match) {
    throw new Error(`seed project with suffix -${suffix} not found in /api/projects response`);
  }
  return match;
}

/**
 * Resolve a worker user id by username (for the assigned-worker-edit
 * arm). The seeded workers are arbeiter1 / arbeiter2.
 */
async function resolveUserIdByUsername(
  ownerRequest: APIRequestContext,
  username: string,
): Promise<string> {
  const resp = await ownerRequest.get('/api/users');
  expect(resp.ok(), `user fetch failed: ${resp.status()} ${await resp.text()}`).toBe(true);
  const body = (await resp.json()) as { users: Array<{ id: string; username: string }> };
  const match = body.users.find((u) => u.username === username);
  if (!match) {
    throw new Error(`seed user "${username}" not found in /api/users response`);
  }
  return match.id;
}

/**
 * Park the office observer on the Project Management list. This view
 * renders one row per project with the planned-date column and the
 * assigned workers — every field the list arms mutate. The whole point
 * of AC-277 is "without manual refresh" — every assertion below is allowed to consume only the SSE-driven
 * invalidation; no `goto`, `reload`, or visibility-change after this
 * initial mount.
 */
async function parkOfficeOnProjectList(officePage: Page): Promise<void> {
  await officePage.goto('/projects');
  await expect(officePage.getByTestId('project-table')).toBeVisible();
}

/**
 * Snapshot a seeded project's row signal — the row count via a regex
 * match on project number, plus the row's text content.
 *
 * Returned together so the propagation poll can assert on either signal
 * using a single read.
 */
interface RowReadout {
  /** number of rows whose accessible name matches the regex. */
  matchCount: number;
  /** combined visible text of all matching rows, normalised. */
  text: string;
}

async function readProjectRow(officePage: Page, numberRegex: RegExp): Promise<RowReadout> {
  const rows = officePage.getByRole('row', { name: numberRegex });
  const matchCount = await rows.count();
  if (matchCount === 0) {
    return { matchCount: 0, text: '' };
  }
  // .innerText() concatenates all matched rows' text so a status flip
  // shows up as a string diff; whitespace is collapsed because the row
  // template renders dates with thin spaces and CSS-derived gaps that
  // would otherwise produce noisy diffs.
  const parts: string[] = [];
  for (let i = 0; i < matchCount; i++) {
    parts.push((await rows.nth(i).innerText()).replace(/\s+/g, ' ').trim());
  }
  return { matchCount, text: parts.join(' || ') };
}

/**
 * Assert the office session's row readout changes within the AC-277
 * propagation budget. The poll's 2 s timeout is the gate; a passing
 * implementation resolves on the first project-store re-fetch tick
 * after the SSE frame lands.
 *
 * The previous (`before`) readout is snapshotted by the caller before
 * the mutation; we compare the live read to it and resolve when EITHER
 * the row count or the row text diverges (the planned-date cell, the
 * assigned-worker names).
 */
async function expectOfficeRowChanges(
  officePage: Page,
  numberRegex: RegExp,
  before: RowReadout,
  description: string,
): Promise<RowReadout> {
  await expect
    .poll(
      async () => {
        const now = await readProjectRow(officePage, numberRegex);
        return now.matchCount !== before.matchCount || now.text !== before.text;
      },
      {
        message: `office project-list did not reflect ${description} within the AC-277 propagation budget`,
        timeout: SSE_PROPAGATION_TIMEOUT_MS,
      },
    )
    .toBe(true);
  return readProjectRow(officePage, numberRegex);
}

test.describe('AC-277: project lifecycle propagates from owner mutations to office observer over SSE', () => {
  let officeContext: BrowserContext;
  let officePage: Page;

  test.beforeAll(async ({ browser }) => {
    officeContext = await browser.newContext({ storageState: STORAGE_STATES.office });
    officePage = await officeContext.newPage();

    // The office session parks on the project list once for the suite.
    // Subsequent test arms reuse the same page — the SSE channel must
    // propagate state changes, not a goto / reload.
    await parkOfficeOnProjectList(officePage);
  });

  test.afterAll(async () => {
    await officeContext.close();
  });

  // ------------------------------------------------------------------
  // 1. Owner edits a project's planned dates.
  //
  // Target: `-009` (in_arbeit with seeded planned dates). Shifting the
  // planned end by one day produces a date-cell text diff the
  // row-readout catches.
  // ------------------------------------------------------------------
  test('AC-277: office observer reflects owner planned-dates edit within 2s', async ({
    browser,
  }) => {
    const SUFFIX = '009';
    const numberRegex = new RegExp(`-${SUFFIX}\\b`);
    const before = await readProjectRow(officePage, numberRegex);

    const ownerContext = await browser.newContext({ storageState: STORAGE_STATES.owner });
    try {
      const ownerRequest = ownerContext.request;
      const project = await resolveProjectIdBySuffix(ownerRequest, SUFFIX);
      // Fetch current dates so the new end is deterministically
      // different from the seed value (seed uses `daysFromNow(now, 2)`
      // for `-009`'s plannedEnd; bumping by 5 lands well outside any
      // mid-month rollover edge case).
      const detailResp = await ownerRequest.get(`/api/projects/${project.id}`);
      expect(detailResp.ok(), `project detail fetch failed: ${detailResp.status()}`).toBe(true);
      const detail = (await detailResp.json()) as { plannedEnd: string | null };
      const currentEnd = detail.plannedEnd ? new Date(detail.plannedEnd) : new Date();
      const newEnd = new Date(currentEnd);
      newEnd.setDate(newEnd.getDate() + 5);
      const newEndIso = newEnd.toISOString().slice(0, 10);

      const resp = await ownerRequest.patch(`/api/projects/${project.id}/dates`, {
        data: { plannedEnd: newEndIso },
      });
      expect(resp.ok(), `dates patch failed: ${resp.status()} ${await resp.text()}`).toBe(true);
    } finally {
      await ownerContext.close();
    }

    await expectOfficeRowChanges(officePage, numberRegex, before, 'owner planned-dates edit');
  });

  // ------------------------------------------------------------------
  // 2. Owner edits an assigned-worker set.
  //
  // Target: `-010` (in_arbeit, seeded with arbeiter2 only). Adding
  // arbeiter1 produces a `project_changed` event (an assignment is
  // part of the project, AC-277). The Project Management list renders
  // the assigned-worker names inline, so the row-text diff catches the
  // new worker landing in the office surface — same shape as the
  // dates arm above.
  // ------------------------------------------------------------------
  test('AC-277: office observer reflects owner assigned-worker edit within 2s', async ({
    browser,
  }) => {
    const SUFFIX = '010';
    const numberRegex = new RegExp(`-${SUFFIX}\\b`);
    const before = await readProjectRow(officePage, numberRegex);

    const ownerContext = await browser.newContext({ storageState: STORAGE_STATES.owner });
    try {
      const ownerRequest = ownerContext.request;
      const project = await resolveProjectIdBySuffix(ownerRequest, SUFFIX);

      // Compose the new assigned-worker set: keep current + add
      // arbeiter1. Read the current set off the detail endpoint so the
      // seed-vs-test-mutation history can't drift.
      const detailResp = await ownerRequest.get(`/api/projects/${project.id}`);
      const detail = (await detailResp.json()) as { assignedWorkers: Array<{ userId: string }> };
      const arbeiter1Id = await resolveUserIdByUsername(ownerRequest, 'arbeiter1');
      const currentIds = new Set(detail.assignedWorkers.map((w) => w.userId));
      currentIds.add(arbeiter1Id);

      const resp = await ownerRequest.patch(`/api/projects/${project.id}`, {
        data: { assignedWorkerIds: Array.from(currentIds) },
      });
      expect(resp.ok(), `assigned-worker patch failed: ${resp.status()} ${await resp.text()}`).toBe(
        true,
      );
    } finally {
      await ownerContext.close();
    }

    await expectOfficeRowChanges(officePage, numberRegex, before, 'owner assigned-worker edit');
  });

  // ------------------------------------------------------------------
  // 3. Owner edits a customer while the office has its project open.
  //
  // Project reads nest the customer, so the open page must follow. Uses
  // its own page, which waits for its SSE connection before the edit;
  // the phone number is restored for later specs in the same run.
  // ------------------------------------------------------------------
  test('AC-277: an open project page reflects an owner customer edit within 2s', async ({
    browser,
  }) => {
    const ownerContext = await browser.newContext({ storageState: STORAGE_STATES.owner });
    const detailPage = await officeContext.newPage();
    try {
      const ownerRequest = ownerContext.request;
      const project = await resolveProjectIdBySuffix(ownerRequest, '009');
      const detailResp = await ownerRequest.get(`/api/projects/${project.id}`);
      expect(detailResp.ok(), `project detail fetch failed: ${detailResp.status()}`).toBe(true);
      const { customer } = (await detailResp.json()) as {
        customer: { id: string; phone: string | null; version: number };
      };

      const sseConnected = detailPage.waitForResponse(
        (r) => r.url().endsWith('/api/events') && r.ok(),
      );
      await detailPage.goto(`/projects/${project.id}`);
      await sseConnected;
      await expect(detailPage.getByTestId('project-detail-customer')).toBeVisible();

      const corrected = '+49 30 5550277';
      const edited = await ownerRequest.patch(`/api/customers/${customer.id}`, {
        data: { expectedVersion: customer.version, phone: corrected },
      });
      expect(edited.ok(), `customer patch failed: ${edited.status()}`).toBe(true);
      const { version } = (await edited.json()) as { version: number };

      try {
        await expect(detailPage.getByTestId('project-detail-customer-phone')).toHaveText(
          corrected,
          { timeout: SSE_PROPAGATION_TIMEOUT_MS },
        );
      } finally {
        await ownerRequest.patch(`/api/customers/${customer.id}`, {
          data: { expectedVersion: version, phone: customer.phone },
        });
      }
    } finally {
      await detailPage.close();
      await ownerContext.close();
    }
  });
});
