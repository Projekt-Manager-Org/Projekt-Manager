/**
 * The licence notices of the browser bundle (#1558), on a small real build:
 * the plugin builds on a list that Vite emits.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, type Rolldown } from 'vite';
import { licenseNotices } from '../licenseNotices';

let root: string;

function addPackage(name: string, licenseText?: string) {
  const dir = path.join(root, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.2.3', license: 'MIT', main: 'index.js' }),
  );
  writeFileSync(path.join(dir, 'index.js'), `export default () => console.log('${name}');`);
  if (licenseText) writeFileSync(path.join(dir, 'LICENSE'), licenseText);
}

async function buildImporting(...names: string[]) {
  const imports = names.map((name, i) => `import p${i} from '${name}'; p${i}();`);
  writeFileSync(path.join(root, 'main.js'), imports.join('\n'));
  const result = (await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [licenseNotices()],
    build: { write: false, rolldownOptions: { input: path.join(root, 'main.js') } },
  })) as Rolldown.RolldownOutput;
  return result.output;
}

function notices(output: Awaited<ReturnType<typeof buildImporting>>): string {
  const file = output.find((f) => f.fileName === 'licenses.txt');
  return file?.type === 'asset' ? String(file.source) : '';
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'license-notices-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('#1558: a build ships the licence notices of its packages', () => {
  it('lists every bundled package with its licence text and where to get its source', async () => {
    addPackage('first', 'Copyright First Author');
    addPackage('second', 'Copyright Second Author');

    const text = notices(await buildImporting('first', 'second'));

    expect(text).toContain('Copyright First Author');
    expect(text).toContain('https://www.npmjs.com/package/first/v/1.2.3');
    expect(text).toContain('Copyright Second Author');
    expect(text).toContain('https://www.npmjs.com/package/second/v/1.2.3');
  });

  it('starts each script with a pointer to the notices', async () => {
    addPackage('first', 'Copyright First Author');

    const scripts = (await buildImporting('first')).filter((f) => f.type === 'chunk');

    expect(scripts).toHaveLength(1);
    expect(scripts[0].code).toMatch(/^\/\*!.*\/licenses\.txt \*\//);
  });

  it('takes the licence of eruda, which ships none, from our copy', async () => {
    addPackage('eruda');

    expect(notices(await buildImporting('eruda'))).toContain('Copyright (c) 2016-present liriliri');
  });

  it('fails when a package has no licence text', async () => {
    addPackage('unlicensed');

    await expect(buildImporting('unlicensed')).rejects.toThrow('unlicensed@1.2.3');
  });
});
