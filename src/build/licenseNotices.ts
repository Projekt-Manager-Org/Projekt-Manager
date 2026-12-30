/**
 * Vite plugin: ship the licence notices of the packages in the browser bundle.
 *
 * Vite collects the packages (`build.license`); this turns its list into
 * `/licenses.txt`, which the login screen links to, and starts every script
 * with a pointer to it. A package without a licence text fails the build.
 *
 * Build only: under `npm run dev` the link opens the app.
 *
 * Not covered: `sw.js`, which esbuild bundles and which contains no package.
 *
 * The server's packages need no list: they ship unbundled in the image's
 * `node_modules`, as published on npm. A few were published without a licence
 * file.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { LICENSES_PATH } from '../config/licenses.ts';

/** Vite's list; replaced by the notices before anything is written. */
const LIST_FILENAME = 'licenses.json';

/** Packages published without their licence file, and our copy of it. */
const LICENSE_COPIES: Record<string, string> = {
  eruda: 'licenses/eruda.txt',
};

const HEADER = `Projekt-Manager
License: AGPL-3.0-only
Source: https://github.com/Projekt-Manager-Org/Projekt-Manager

The app in the browser contains the packages below. Each package's page links to its source.
`;

interface BundledPackage {
  name: string;
  version: string;
  identifier?: string;
  text?: string;
}

function licenseText({ name, version, text }: BundledPackage): string {
  if (text) return text;
  const copy = LICENSE_COPIES[name];
  if (!copy) {
    throw new Error(
      `${name}@${version} is in the browser bundle but ships no licence file. ` +
        'Add a copy from its repository to LICENSE_COPIES in src/build/licenseNotices.ts.',
    );
  }
  return readFileSync(path.resolve(import.meta.dirname, copy), 'utf8').trim();
}

function renderPackage(pkg: BundledPackage): string {
  const { name, version, identifier } = pkg;
  return `
${'='.repeat(80)}
${name} ${version}${identifier ? ` (${identifier})` : ''}
https://www.npmjs.com/package/${name}/v/${version}

${licenseText(pkg)}
`;
}

export function licenseNotices(): Plugin {
  return {
    name: 'license-notices',
    apply: 'build',
    config: () => ({
      build: {
        license: { fileName: LIST_FILENAME },
        rolldownOptions: {
          output: { postBanner: `/*! Third-party licences: ${LICENSES_PATH} */` },
        },
      },
    }),
    generateBundle: {
      // After Vite's own plugin has emitted the list.
      order: 'post',
      handler(_options, bundle) {
        const list = bundle[LIST_FILENAME];
        if (list?.type !== 'asset') throw new Error(`Vite emitted no ${LIST_FILENAME}.`);
        const packages = JSON.parse(String(list.source)) as BundledPackage[];
        delete bundle[LIST_FILENAME];
        this.emitFile({
          type: 'asset',
          fileName: LICENSES_PATH.slice(1),
          source: HEADER + packages.map(renderPackage).join(''),
        });
      },
    },
  };
}
