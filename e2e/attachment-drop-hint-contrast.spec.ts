import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * #1345: the drop zone fills while a file is dragged over it; its text
 * stays at WCAG AA there. The seeded users store `system`, so
 * `colorScheme` picks the theme.
 */
for (const scheme of ['light', 'dark'] as const) {
  test.describe(() => {
    test.use({ colorScheme: scheme });

    test(`#1345: drop zone text meets AA contrast while a file is dragged over, ${scheme} theme`, async ({
      page,
    }) => {
      const res = await page.request.get('/api/projects?limit=1');
      const projectId = ((await res.json()) as { data: { id: string }[] }).data[0]!.id;
      await page.goto(`/projects/${projectId}`);
      const html = page.locator('html');
      if (scheme === 'dark') await expect(html).toHaveAttribute('data-theme', 'dark');
      else await expect(html).not.toHaveAttribute('data-theme', 'dark');
      // axe would otherwise read the fill mid-transition.
      await page.addStyleTag({ content: '* { transition: none !important; }' });

      const zone = page.getByTestId('upload-drop-zone');
      const dataTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['%PDF'], 'Angebot.pdf', { type: 'application/pdf' }));
        return dt;
      });
      await zone.dispatchEvent('dragenter', { dataTransfer });
      await expect(zone).toHaveClass(/uploadDropZoneActive/);

      const results = await new AxeBuilder({ page })
        .include('[data-testid="upload-drop-zone"]')
        .withRules(['color-contrast'])
        .analyze();
      // Text axe cannot measure (incomplete) would pass unchecked.
      const offenders = [...results.violations, ...results.incomplete].flatMap((v) =>
        v.nodes.map((n) => `${n.target.join(' ')} — ${n.any[0]?.message ?? v.help}`),
      );
      expect(offenders, offenders.join('\n')).toEqual([]);
    });
  });
}
