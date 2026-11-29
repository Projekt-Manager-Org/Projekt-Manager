import { test, expect, type APIRequestContext } from '@playwright/test';
import { STORAGE_STATES } from './storage-states';
import { clickView } from './nav-helpers';

/**
 * E2E — Aktivität view's recipient-scoped default + "Alles anzeigen" toggle.
 *
 * Pins AC-660, AC-661 and AC-662 from `docs/spec/verification.md §15.24`
 * and the default rendering rules in `docs/spec/ui/management.md §8.13`.
 *
 * Default view: only rows where the caller is a resolved notification-
 * rule recipient. `Alles anzeigen` toggle switches to the full RBAC-
 * scoped feed. Toggle state is local-only; navigation away and back
 * restores the default.
 *
 * Empty-state copy differs from AC-627:
 *   - Rules exist + caller is not a recipient → `"Keine
 *     Benachrichtigungen für Sie. `Alles anzeigen` für den vollständigen
 *     Aktivitätsverlauf."`
 *   - `Alles anzeigen` toggled on + RBAC feed empty → `"Keine Aktivität"`.
 *
 * Uses `chromium-mutating` because the spec seeds rules via the API to
 * drive the recipient-scoping observation. The AC-662 test disables the
 * rules that admit the owner by role while it runs, so entries earlier
 * specs recorded cannot fill the owner's default view.
 */

test.describe.configure({ mode: 'serial' });

/**
 * Remove every pre-existing rule for a given eventClass, so the AC-662
 * test can post its own bookkeeper-only rule for that class.
 */
async function clearRulesForEvent(request: APIRequestContext, eventClass: string): Promise<void> {
  const listRes = await request.get('/api/notification-rules');
  expect(listRes.ok(), `GET /api/notification-rules failed: ${listRes.status()}`).toBe(true);
  // The endpoint returns a paginated envelope: { data: [...], total: N }.
  const body = (await listRes.json()) as { data: Array<{ id: string; eventClass: string }> };
  const rules = body.data ?? [];
  for (const rule of rules) {
    if (rule.eventClass === eventClass) {
      const delRes = await request.delete(`/api/notification-rules/${rule.id}`);
      expect(
        delRes.ok(),
        `DELETE /api/notification-rules/${rule.id} failed: ${delRes.status()}`,
      ).toBe(true);
    }
  }
}

// ---------------------------------------------------------------
// AC-660 — Default is recipient-scoped; toggle switches to full view
// ---------------------------------------------------------------
test.describe('AC-660: Aktivität defaults to recipient-scoped; Alles anzeigen switches to full feed', () => {
  test.describe('owner', () => {
    test.use({ storageState: STORAGE_STATES.owner });

    /** Rules admitting the owner that the AC-662 test disables. */
    const disabledRuleIds: string[] = [];

    // Restore the seed rule for `project.archived → owner` that the
    // 'distinctive empty-state' test clears for fixture isolation, and
    // re-enable the owner rules it disables. Without this, specs that
    // run after this file find no owner-recipient rule and see 0 rows in
    // the default view.
    test.afterAll(async ({ browser }) => {
      const ctx = await browser.newContext({ storageState: STORAGE_STATES.owner });
      try {
        // Soft, so one failed restore does not skip the others.
        for (const id of disabledRuleIds) {
          const res = await ctx.request.patch(`/api/notification-rules/${id}`, {
            data: { enabled: true },
          });
          expect.soft(res.ok(), `re-enabling rule ${id} failed: ${res.status()}`).toBe(true);
        }
        const res = await ctx.request.post('/api/notification-rules', {
          data: {
            eventClass: 'project.archived',
            recipientSpec: { roles: ['owner'], includeAssignedWorkers: false, userIds: [] },
            enabled: true,
          },
        });
        expect
          .soft(res.ok(), `restoring the owner archive rule failed: ${res.status()}`)
          .toBe(true);
      } finally {
        await ctx.close();
      }
    });

    test('AC-661: toggle state is local-only: navigation returns to the default', async ({
      page,
    }) => {
      await page.goto('/');
      await clickView(page, 'aktivitaet');

      // Default view — toggle reads "Alles anzeigen" unchecked.
      const toggle = page.getByTestId('activity-recipient-toggle');
      await expect(toggle).toBeVisible();
      await expect(toggle).not.toBeChecked();

      // Activate — full RBAC feed.
      await toggle.check();
      await expect(toggle).toBeChecked();

      // Navigate away and back — toggle resets to default (unchecked).
      await clickView(page, 'kanban');
      await page.getByTestId('kanban-board').waitFor();
      await clickView(page, 'aktivitaet');
      await expect(page.getByTestId('activity-recipient-toggle')).not.toBeChecked();
    });

    test('AC-662: distinctive empty-state when rules exist but caller is not a recipient', async ({
      page,
    }) => {
      // Fixture isolation: the recipient-scoped view applies the rules as
      // they are now to every entry earlier specs recorded, so no rule
      // may admit the owner by role. Replace the `project.archived` rules
      // with a bookkeeper-only one (rules exist, the caller is not a
      // recipient), and disable every other enabled rule naming the owner
      // role, e.g. the seeded `project.attachment_added`; `afterAll`
      // re-enables exactly those. Rules naming the owner by user id or
      // as an assigned worker are not isolated: the owner is never
      // assignable (AC-515), and no spec names the owner by id.
      await clearRulesForEvent(page.request, 'project.archived');
      const listRes = await page.request.get('/api/notification-rules');
      expect(listRes.ok(), `GET /api/notification-rules failed: ${listRes.status()}`).toBe(true);
      const { data: rules } = (await listRes.json()) as {
        data: { id: string; enabled: boolean; recipientSpec: { roles: string[] } }[];
      };
      for (const rule of rules) {
        if (!rule.enabled || !rule.recipientSpec.roles.includes('owner')) continue;
        const res = await page.request.patch(`/api/notification-rules/${rule.id}`, {
          data: { enabled: false },
        });
        expect(res.ok(), `disabling rule ${rule.id} failed: ${res.status()}`).toBe(true);
        disabledRuleIds.push(rule.id);
      }

      const fixtureRes = await page.request.post('/api/notification-rules', {
        data: {
          eventClass: 'project.archived',
          recipientSpec: {
            roles: ['bookkeeper'],
            includeAssignedWorkers: false,
            userIds: [],
          },
          enabled: true,
        },
      });
      expect(fixtureRes.status()).toBe(201);

      await page.goto('/');
      await clickView(page, 'aktivitaet');

      // Default recipient-scoped view empty → the distinctive copy
      // appears. The exact German literal is spec-pinned by AC-662.
      const empty = page.getByTestId('activity-recipient-empty-state');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText('Keine Benachrichtigungen für Sie');
      await expect(empty).toContainText('Alles anzeigen');
    });

    test('AC-627: Alles anzeigen switches to the full feed; empty copy reverts to "Keine Aktivität"', async ({
      page,
    }) => {
      await page.goto('/');
      await clickView(page, 'aktivitaet');

      // Toggle to "Alles anzeigen".
      await page.getByTestId('activity-recipient-toggle').check();

      // Apply a far-future `from` filter so the RBAC feed is empty —
      // the full-feed empty state MUST read "Keine Aktivität", not
      // the recipient-scoped variant.
      await page.getByTestId('audit-filter-from').fill('2099-01-01');

      const list = page.getByTestId('audit-list');
      const empty = list.getByTestId('audit-empty-state');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText('Keine Aktivität');
    });
  });
});
