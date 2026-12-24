import { test, expect, type Page } from '@playwright/test';
import { addDays, format, setDate } from 'date-fns';
import { STORAGE_STATES } from './storage-states';

/**
 * E2E Kanban board flows
 *
 * Integration scenarios extracted from the original smoke test. The smoke
 * test is now a minimal boot-and-round-trip check (see smoke.spec.ts); this
 * file exercises the specific features that were previously bundled into
 * one 247-line mega-test. Each scenario is self-contained: it inherits a
 * logged-in context from the shared storageState (see e2e/auth.setup.ts
 * and playwright.config.ts), navigates to `/`, and starts from a clean
 * Kanban view. The per-test login was removed in favour of the shared
 * auth state because repeated logins would trip the 5-per-minute login
 * rate limit (src/server/config/index.ts:33) and 429 the 6th+ test.
 *
 * Seed data assumptions (inherited from the previous smoke test):
 *   - User: inhaber / changeme (Thomas Berger, admin/owner)
 *   - 19 projects distributed across 9 states
 *   - 3 projects in rechnung_faellig
 *   - 2 projects in geplant (both with planned dates)
 *   - 4+ projects without dates
 *
 * Project IDs are auto-generated UUIDs — tests discover them dynamically
 * from the page rather than hardcoding.
 */

/** The widest viewport on which a click opens the project's page, not the panel. */
const NARROW_MAX_WIDTH = 768;

// Run this file's tests serially within a single worker. The suite has
// no DB reset between tests and every test operates on the same seeded
// geplant card (via `.first()`), so parallel workers racing on writes
// produce flaky "last-write-wins" failures — the date-mutation tests in
// particular would see each other's values after `page.reload()`, and
// the net-zero state-transition teardown established in d9d8203 only
// covers the forward/backward tests. Serial mode is a narrow constraint
// (tests in other files still parallelize), and it pairs with
// `fullyParallel: true` at the config level.
test.describe.configure({ mode: 'serial' });

test.describe('Kanban board flows', () => {
  test.beforeEach(async ({ page }) => {
    // Auth is supplied by the shared storageState (see auth.setup.ts);
    // all we need here is the initial navigation so every test starts
    // from a freshly loaded board. The visibility assertion pins the
    // pre-condition that the authenticated render actually succeeded.
    await page.goto('/');
    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });

  test.describe('Kanban board render', () => {
    test('AC-788: scrolls a board wider than the viewport to its last column', async ({ page }) => {
      // At 900px the tiers collapse columns; expanding every one
      // makes the board wider than the viewport. A horizontal wheel — not
      // scrollIntoView, which also moves an overflow-hidden board — proves
      // the user can reach the last column.
      await page.setViewportSize({ width: 900, height: 900 });
      // At 900px (tier 1) every column collapses; Angebot's collapse shows
      // the tier applied.
      await expect(page.getByTestId('column-header-angebot')).toHaveCount(0);
      const states = [
        'anfrage',
        'angebot',
        'beauftragt',
        'geplant',
        'in_arbeit',
        'abnahme',
        'rechnung_faellig',
        'abgerechnet',
        'erledigt',
      ];
      for (const state of states) {
        const header = page.getByTestId(`column-header-${state}`);
        if ((await header.count()) === 0) {
          await page.getByTestId(`kanban-column-${state}`).click();
          await expect(header).toBeVisible();
        }
      }
      const last = page.getByTestId('kanban-column-erledigt');
      await expect(last).not.toBeInViewport({ ratio: 1 });

      await page.getByTestId('column-header-anfrage').hover();
      await page.mouse.wheel(10_000, 0);
      await expect(last).toBeInViewport({ ratio: 1 });
    });
  });

  test.describe('State transitions', () => {
    // Net-zero teardown note: the kanban-flows suite has no DB reset
    // between tests (playwright.config.ts has no globalSetup, and the
    // web server is reused across tests). Each mutating test must
    // restore the seed state it touched — otherwise a later test that
    // picks a `.first()` card from the same column gets a different
    // card than the seed promises, cascading into count-assertion
    // failures that look unrelated to the real cause.
    // Read the integer count displayed in a column-count badge. Returned
    // as a number so the assertion can express transitions relative to
    // the count seen at test start — earlier mutating suites in the
    // serial bucket (invoices, daten-jobs) reshape the
    // seed before kanban-flows runs, so pinning to a literal "2" / "3"
    // is brittle.
    async function readColumnCount(page: Page, status: string) {
      const text = await page.getByTestId(`column-count-${status}`).textContent();
      return Number((text ?? '').trim());
    }

    test('AC-458: moves a card forward and back from the board', async ({ page }) => {
      // Transitions live on the Kanban card only — the detail panel
      // carries no forward / backward buttons.
      const initialGeplant = await readColumnCount(page, 'geplant');

      const geplantColumn = page.getByTestId('kanban-column-geplant');
      const geplantCard = geplantColumn.locator('[data-testid^="project-card-"]').first();
      const cardTestId = await geplantCard.getAttribute('data-testid');
      const projectId = cardTestId!.replace('project-card-', '');

      await geplantCard.getByTestId(`forward-button-${projectId}`).click();
      const forwardDialog = page.getByTestId('confirm-dialog');
      await expect(forwardDialog).toBeVisible();
      await page.getByTestId('confirm-ok').click();
      await expect(forwardDialog).not.toBeVisible();

      // Verify the card is now in the "In Arbeit" column.
      const movedCard = page
        .getByTestId('kanban-column-in_arbeit')
        .getByTestId(`project-card-${projectId}`);
      await expect(movedCard).toBeVisible();
      await expect(page.getByTestId('column-count-geplant')).toHaveText(String(initialGeplant - 1));

      // Net-zero teardown: move the card back to geplant via the backward
      // arrow so later tests see the seed column counts restored.
      await movedCard.getByTestId(`backward-button-${projectId}`).click();
      const backwardDialog = page.getByTestId('confirm-dialog');
      await expect(backwardDialog).toBeVisible();
      await page.getByTestId('confirm-ok').click();
      await expect(backwardDialog).not.toBeVisible();
      await expect(
        page.getByTestId('kanban-column-geplant').getByTestId(`project-card-${projectId}`),
      ).toBeVisible();
      await expect(page.getByTestId('column-count-geplant')).toHaveText(String(initialGeplant));
    });
  });

  test.describe('Detail panel date editing', () => {
    test('AC-7: a date changed in the panel survives a reload', async ({ page }) => {
      // Both geplant projects have dates from seed data — only end date is changed.
      const geplantColumn = page.getByTestId('kanban-column-geplant');
      const geplantCard = geplantColumn.locator('[data-testid^="project-card-"]').first();
      const cardTestId = (await geplantCard.getAttribute('data-testid'))!;
      await geplantCard.click();
      await expect(page.getByTestId('detail-panel')).toBeVisible();

      // Wait for the PATCH to land before moving on, otherwise the next steps
      // may race the optimistic update against the actual server commit.
      // The offset lies past the seed's latest geplant end (12 days from
      // today, src/server/seed/business.ts): the date must change, or no
      // PATCH is sent, and an end before the start is refused.
      const plannedEnd = format(addDays(new Date(), 14), 'yyyy-MM-dd');
      const endDateInput = page.getByTestId('detail-date-end');
      // Dates commit on blur (not change) — intermediate empty values
      // emitted by native `<input type="date">` during keyboard edits
      // would otherwise clobber the other date. fill() + blur()
      // matches a real user leaving the field.
      await endDateInput.fill(plannedEnd);
      await Promise.all([
        page.waitForResponse(
          (r) => /\/api\/projects\/[^/]+\/dates$/.test(r.url()) && r.request().method() === 'PATCH',
        ),
        endDateInput.blur(),
      ]);
      await expect(endDateInput).toHaveValue(plannedEnd);

      await page.reload();
      await page.getByTestId(cardTestId).click();
      await expect(page.getByTestId('detail-date-end')).toHaveValue(plannedEnd);
    });
  });

  test.describe('Board and calendar', () => {
    test('AC-847: a click on a project opens it, on wide and narrow viewports', async ({
      page,
      browser,
    }) => {
      // Created here, not taken from the seed: a one-day block in the current
      // month, on which the calendar opens, is one bar on both views.
      const stamp = Date.now() % 1_000_000_000;
      const customer = await page.request.post('/api/customers', {
        data: { name: `Öffnen ${stamp}` },
      });
      expect(customer.ok(), `customer POST ${customer.status()}`).toBe(true);
      const number = `OPEN-${stamp}`;
      const created = await page.request.post('/api/projects', {
        data: {
          number,
          title: 'Öffnen',
          customerId: (await customer.json()).id,
          plannedStart: format(setDate(new Date(), 15), 'yyyy-MM-dd'),
        },
      });
      expect(created.ok(), `project POST ${created.status()}`).toBe(true);
      const id = (await created.json()).id as string;

      try {
        await page.reload();
        const panel = page.getByTestId('detail-panel');

        await test.step('wide: the panel over the board', async () => {
          await page.setViewportSize({ width: NARROW_MAX_WIDTH + 1, height: 1080 });
          const card = page.getByTestId(`project-card-${id}`);
          await expect(page.getByTestId('kanban-column-anfrage')).toBeVisible();
          if ((await card.count()) === 0) await page.getByTestId('kanban-column-anfrage').click();
          await card.click();
          await expect(panel).toContainText(number);
          await expect(page.getByTestId('kanban-board')).toBeVisible();
          await page.getByTestId('detail-close').click();
          await expect(panel).toHaveCount(0);
        });

        await test.step('wide: the panel over the calendar', async () => {
          await page.goto('/calendar');
          await page.getByTestId(`calendar-bar-${id}`).click();
          await expect(panel).toContainText(number);
          await expect(page.getByTestId('calendar-view')).toBeVisible();
        });

        const context = await browser.newContext({
          storageState: STORAGE_STATES.owner,
          viewport: { width: NARROW_MAX_WIDTH, height: 1024 },
        });
        try {
          const phone = await context.newPage();
          const detail = phone.getByTestId('project-detail-page');

          await test.step('narrow: the page, from the board', async () => {
            await phone.goto('/kanban');
            // Too narrow for expanded columns.
            await phone.getByTestId('kanban-column-anfrage').click();
            await phone.getByTestId(`project-card-${id}`).click();
            await expect(detail).toContainText(number);
          });

          await test.step('narrow: the page, from the calendar', async () => {
            await phone.goto('/calendar');
            await phone.getByTestId(`calendar-bar-${id}`).click();
            await expect(detail).toContainText(number);
          });
        } finally {
          await context.close();
        }
      } finally {
        // Archive the fixture so later tests see the board they expect.
        // Soft: a failed cleanup must not mask the failing step.
        const res = await page.request.delete(`/api/projects/${id}`);
        expect.soft(res.ok(), `archive ${id}: ${res.status()}`).toBe(true);
      }
    });

    test('AC-465: filters to projects without dates via the calendar counter', async ({ page }) => {
      // Grab a geplant card ID — geplant projects have dates in seed data, so
      // this specific card must NOT show up once the dateless filter is applied.
      const geplantColumn = page.getByTestId('kanban-column-geplant');
      const geplantCard = geplantColumn.locator('[data-testid^="project-card-"]').first();
      const cardTestId = await geplantCard.getAttribute('data-testid');
      const projectId = cardTestId!.replace('project-card-', '');

      // Open calendar view where the "Projekte ohne Termin" counter lives.
      await page.getByTestId('view-toggle-kalender').click();
      await expect(page.getByTestId('calendar-view')).toBeVisible();

      // The "X Projekte ohne Termin" counter below the calendar.
      const noDatesCounter = page.getByTestId('no-dates-counter');
      await expect(noDatesCounter).toBeVisible();
      await expect(noDatesCounter).toContainText('Projekte ohne Termin');
      await noDatesCounter.click();

      // Back on Kanban, filtered to projects without dates.
      // The geplant card has dates — it must NOT appear in the dateless filter.
      await expect(page.getByTestId('kanban-board')).toBeVisible();
      await expect(page.getByTestId(`project-card-${projectId}`)).not.toBeVisible();
      // Verify dateless projects are actually shown, and only those
      const visibleCards = page.locator('[data-testid^="project-card-"]');
      const cardCount = await visibleCards.count();
      expect(cardCount).toBeGreaterThan(0);
      const cardDates = page.locator('[data-testid^="card-dates-"]');
      await expect(cardDates).toHaveCount(cardCount);
      for (const dates of await cardDates.all()) {
        await expect(dates).toHaveText('Kein Termin');
      }
    });
  });

  test.describe('Session and navigation', () => {
    test('AC-395: a reload keeps the user signed in', async ({ page }) => {
      await page.reload();
      await expect(page.getByTestId('kanban-board')).toBeVisible();
      await expect(page.getByTestId('login-form')).not.toBeVisible();
      await expect(page.getByTestId('user-indicator')).toContainText('Thomas Berger');
    });

    test('back button does not leak project data after logout', async ({ browser }) => {
      // This test must own its own browser context and its own session —
      // it logs out via the UI, which destroys the server-side session
      // behind the shared storageState cookie. If we consumed the shared
      // `page` fixture here, parallel workers running other tests would
      // suddenly see `Sitzung abgelaufen` mid-flight because their
      // cookie is the same one we just invalidated. The whole point of
      // running Playwright with fullyParallel is that tests don't
      // interfere with each other — this test opts out of the shared
      // state by construction.
      const context = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 1920, height: 1080 },
      });
      const page = await context.newPage();
      try {
        // Perform a dedicated login so we have our own session to kill.
        await page.goto('/');
        await page.getByTestId('login-username').fill('inhaber');
        await page.getByTestId('login-password').fill('changeme');
        await page.getByTestId('login-submit').click();
        await expect(page.getByTestId('kanban-board')).toBeVisible();

        // Discover a project ID we can later assert is gone from the DOM.
        const geplantColumn = page.getByTestId('kanban-column-geplant');
        const geplantCard = geplantColumn.locator('[data-testid^="project-card-"]').first();
        const cardTestId = await geplantCard.getAttribute('data-testid');
        const projectId = cardTestId!.replace('project-card-', '');

        // Navigate to the calendar view before logging out so the browser
        // has at least one traversable history entry to go back to. The
        // original monolithic smoke test covered AC-26 after many view
        // toggles, which incidentally supplied the history `goBack()`
        // expects — the split version was missing that setup, and
        // `page.goBack()` on a context with only the auto-redirect from
        // `/` to `/kanban` in its history is a no-op. The assertion
        // below still exercises AC-26: after logout the router must not
        // re-render project data for any historical URL.
        await page.getByTestId('view-toggle-kalender').click();
        await expect(page.getByTestId('calendar-view')).toBeVisible();
        await page.getByTestId('view-toggle-kanban').click();
        await expect(page.getByTestId('kanban-board')).toBeVisible();

        // Sign out (AC-25 is asserted in smoke.spec.ts).
        await page.getByTestId('user-indicator').click();
        await page.getByTestId('logout-button').click();

        await expect(page.getByTestId('login-form')).toBeVisible();
        await expect(page.getByTestId('kanban-board')).not.toBeVisible();

        // AC-26: After logout, back button must not reveal project data
        await page.goBack();
        await expect(page.getByTestId('login-form')).toBeVisible();
        await expect(page.getByTestId('kanban-board')).not.toBeVisible();
        await expect(page.getByTestId(`project-card-${projectId}`)).not.toBeVisible();
      } finally {
        await context.close();
      }
    });
  });
});
