/**
 * The manifest in a production build (AC-849). The e2e walk
 * (`e2e/app-shell.spec.ts`) runs the dev server, which serves the manifest
 * through another hook of the `brand-app-shell` plugin.
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BRANDING } from '../brandingConfig';
import { buildPwaManifest } from '../pwaManifest';
import { brandAppShell } from '../../build/brandAppShell';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

describe('AC-849: a build ships the manifest the page links', () => {
  it('emits the generator output at the path index.html links to', () => {
    const emitFile = vi.fn();
    const plugin = brandAppShell();
    // Rollup calls `generateBundle` with the plugin context as `this`.
    (plugin.generateBundle as (this: { emitFile: unknown }) => void).call({ emitFile });

    expect(emitFile).toHaveBeenCalledTimes(1);
    const emitted = emitFile.mock.calls[0][0] as { fileName: string; source: string };
    expect(readFileSync(path.join(repoRoot, 'index.html'), 'utf8')).toContain(
      `href="/${emitted.fileName}"`,
    );
    expect(JSON.parse(emitted.source)).toEqual(buildPwaManifest(BRANDING));
  });

  it('has no static manifest under public/, which would overwrite the emitted one', () => {
    expect(existsSync(path.join(repoRoot, 'public/manifest.webmanifest'))).toBe(false);
  });
});
