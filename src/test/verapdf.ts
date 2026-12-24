/**
 * PDF/A-3B validation for tests (AC-693), by veraPDF in its container: it
 * needs a JVM, which neither the app nor a dev machine carries (ADR-0026
 * § E-invoice format).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PIN_FILE = path.resolve(import.meta.dirname, '../../docker-compose.verapdf.yml');

interface Report {
  report: {
    jobs: {
      itemDetails: { name: string };
      validationResult?: {
        details: { ruleSummaries: { clause: string; testNumber: number; description: string }[] };
      }[];
    }[];
  };
}

function pinnedImage(): string {
  const image = /^\s+image: (\S+@sha256:\S+)$/m.exec(readFileSync(PIN_FILE, 'utf8'))?.[1];
  if (!image) throw new Error(`no digest-pinned image in ${PIN_FILE}`);
  return image;
}

/** The PDF/A-3B rules each document breaks, by document name; none when it conforms. */
export function pdfA3Violations(documents: Record<string, Uint8Array>): Record<string, string[]> {
  const names = Object.keys(documents);
  const dir = mkdtempSync(path.join(tmpdir(), 'verapdf-'));
  try {
    for (const name of names) writeFileSync(path.join(dir, `${name}.pdf`), documents[name]!);
    // With a network, starting and stopping the container fails browser tests in other
    // checkouts (#1439). Without the hostname, the JVM waits 10 s for a name lookup.
    const { stdout, stderr, error } = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '--hostname=localhost',
        // The image's own user cannot enter the 0700 directory.
        `--user=${process.getuid!()}:${process.getgid!()}`,
        `--volume=${dir}:/data:ro`,
        pinnedImage(),
        '--flavour',
        '3b',
        '--format',
        'json',
        ...names.map((name) => `/data/${name}.pdf`),
      ],
      { encoding: 'utf8' },
    );
    if (error) throw error;
    // Exit code 1 means "not compliant", so the report decides, not the code.
    if (!stdout.startsWith('{')) throw new Error(`veraPDF wrote no report: ${stderr}`);
    const { jobs } = (JSON.parse(stdout) as Report).report;
    return Object.fromEntries(
      names.map((name) => {
        const job = jobs.find(({ itemDetails }) => itemDetails.name === `/data/${name}.pdf`);
        const result = job?.validationResult?.[0];
        if (!result) throw new Error(`veraPDF did not validate ${name}: ${JSON.stringify(job)}`);
        const broken = result.details.ruleSummaries.map(
          (rule) => `${rule.clause}-${rule.testNumber}: ${rule.description}`,
        );
        return [name, broken];
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
