import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This project is ESM (`"type": "module"` in package.json), so
// `__dirname` is not defined — derive it from `import.meta.url`
// before resolving paths.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Preload `.env` into this config process so the webServer command
// inherits MINIO_*, POSTGRES_PASSWORD, and any other secrets the dev
// environment relies on. The E2E-specific overrides below (the API/Vite
// ports, DATABASE_URL) then beat the file values because `webServer.env`
// is merged on top of process.env.
//
// `dev:e2e:server` (see package.json) intentionally skips Node's
// `--env-file-if-exists=.env` — otherwise Node would re-read the file
// in the child process and clobber the override values (Node's
// `--env-file` semantics: file wins over environment).
try {
  process.loadEnvFile(path.resolve(__dirname, '.env'));
} catch {
  // .env missing — rely on the ambient environment.
}

// E2E host ports. Defaults keep the suite off `npm run dev`'s ports
// (3000/5173); `.env` overrides them, one port block per checkout (#1356).
const E2E_VITE_PORT = Number(process.env.E2E_VITE_PORT) || 5174;
const E2E_API_PORT = Number(process.env.E2E_API_PORT) || 3100;
// Longer than any queue of real runs; a forgotten `--ui` gets this far.
const QUEUE_TIMEOUT_MS = 60 * 60_000;
const E2E_BASE_URL = `http://localhost:${E2E_VITE_PORT}`;
const E2E_DB_HOST_PORT = process.env.DB_HOST_PORT || '5432';

// The Playwright process itself needs DATABASE_URL pointed at the
// isolated E2E database — auth.setup.ts opens a direct DB handle
// (createDatabase → process.env.DATABASE_URL) to run `migrate()` +
// `seed(force: true)`. Without this override, the setup would
// truncate-and-reseed the developer's main `projekt_manager` DB,
// defeating the whole point of the isolation. The default port follows
// DB_HOST_PORT (the dev compose host bind) so a second checkout targets its
// own Postgres; E2E_DATABASE_URL still overrides the whole URL.
const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ||
  `postgresql://pm:${process.env.POSTGRES_PASSWORD || 'changeme'}@localhost:${E2E_DB_HOST_PORT}/projekt_manager_e2e`;
process.env.DATABASE_URL = E2E_DATABASE_URL;

// Same isolation argument for the object store: the Playwright process
// also opens a direct S3 client in auth.setup.ts to wipe the bucket
// before each run, and the webServer-spawned dev:e2e backend serves
// uploads against whatever STORAGE_BUCKET it sees. Override here (and
// again in webServer.env below) so test attachments land in the
// isolated `projekt-manager-e2e` bucket — leaving the dev bucket the
// operator works against on `npm run dev` untouched. Provisioned by
// docker/init-storage.sh; see docker-compose.storage-emulator.yml.
const E2E_STORAGE_BUCKET = process.env.STORAGE_BUCKET_E2E || 'projekt-manager-e2e';
process.env.STORAGE_BUCKET = E2E_STORAGE_BUCKET;

// Per-run binary `age` identity for the e2e webServer (ADR-0024). The
// boot probe (`assertBinaryIdentityLoaded`) refuses to start the app
// without a tmpfs-loaded identity matching `BINARY_AGE_RECIPIENT`. In
// production the operator pastes via `load-binary-key.sh`; in unit
// tests `src/test/integration-setup.ts` generates a per-PID keypair.
//
// E2E generates a throwaway pair ONCE per `npx playwright test`
// invocation, stashes the private half in `os.tmpdir()`, and passes
// both env vars to the webServer below. The `PM_E2E_BINARY_GENERATED`
// sentinel guards against regeneration in worker processes: Playwright
// re-evaluates this config in each test worker, and regenerating per
// worker leaves `auth.setup.ts`'s seed wrapping invoice DEKs against a
// keypair the webServer (spawned with the MAIN runner's keypair) cannot
// unwrap. Workers inherit `BINARY_AGE_RECIPIENT` /
// `BINARY_AGE_IDENTITY_PATH` + the sentinel from the main process and
// skip the keygen+writeFile leg.
const { ageKeyPair } = await import('./src/test/ageKeys.js');
const os = await import('node:os');
if (!process.env.PM_E2E_BINARY_GENERATED) {
  const E2E_BINARY_IDENTITY_PATH = path.join(
    os.tmpdir(),
    `pm-e2e-binary-identity-${process.pid}.txt`,
  );
  const { identity: E2E_BINARY_IDENTITY, recipient: E2E_BINARY_RECIPIENT } = ageKeyPair('pq');
  fs.writeFileSync(E2E_BINARY_IDENTITY_PATH, E2E_BINARY_IDENTITY + '\n', { mode: 0o600 });
  process.on('exit', () => {
    try {
      fs.unlinkSync(E2E_BINARY_IDENTITY_PATH);
    } catch {
      // Already gone or never written — nothing to clean.
    }
  });

  // Mirror the DATABASE_URL / STORAGE_BUCKET pattern above: the Playwright
  // runner itself opens a direct backend handle in `auth.setup.ts` to run
  // `seed({ force: true })`, which constructs InvoiceService and calls
  // `getEnv()` — so the runner process needs these too, not just the
  // spawned webServer. Locally `.env` supplies them globally; in CI no
  // `.env` exists, and the seed throws "STORAGE_* and BINARY_AGE_RECIPIENT
  // / BINARY_AGE_IDENTITY_PATH are required" without this assignment.
  process.env.BINARY_AGE_RECIPIENT = E2E_BINARY_RECIPIENT;
  process.env.BINARY_AGE_IDENTITY_PATH = E2E_BINARY_IDENTITY_PATH;
  // The generated identity is the whole keyring; a developer `.env`'s
  // retired list would make the boot probe refuse it.
  process.env.BINARY_AGE_RETIRED_RECIPIENTS = '';
  process.env.PM_E2E_BINARY_GENERATED = '1';
}
const E2E_BINARY_RECIPIENT = process.env.BINARY_AGE_RECIPIENT!;
const E2E_BINARY_IDENTITY_PATH = process.env.BINARY_AGE_IDENTITY_PATH!;

// Per-run takeout staging directory. Same isolation argument as the DB, the
// bucket and the identity above — and the one resource that did not get the
// treatment. `daten-jobs.spec.ts` drives an export + import roundtrip, so
// without an override the webServer stages every `<jobId>.zip` in the env
// default (`<tmpdir>/projekt-manager-takeout`), shared with `npm run dev`.
// Nothing reclaims them: the TTL reaper only sweeps `ready` rows on a 24h
// clock and the e2e database is dropped at end-of-run, so the rows naming
// the archives vanish before anything deletes the files. Measured: 41 zips
// left behind by a single run.
//
// Named for the MAIN runner's PID under the same `projekt-manager-takeout-
// test-<pid>` convention the vitest suite uses (`integration-setup.ts` §4),
// so the dead-PID sweep in `integration-globalsetup.ts` reaps whatever the
// exit hook below misses. The root is a local literal rather than an import
// for the same reason as the storage-state path below — this config must not
// pull a project `.ts` file into its resolution.
//
// The guard doubles as the worker sentinel (Playwright re-evaluates this
// config per worker, and workers inherit the value) and honours an operator
// override from `.env`.
if (!process.env.TAKEOUT_STAGING_DIR) {
  const stagingDir = path.join(os.tmpdir(), `projekt-manager-takeout-test-${process.pid}`);
  process.env.TAKEOUT_STAGING_DIR = stagingDir;
  process.on('exit', () => {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Never created or already swept — nothing to clean.
    }
  });
}
const E2E_TAKEOUT_STAGING_DIR = process.env.TAKEOUT_STAGING_DIR!;

// Ubuntu 24.04's `kernel.apparmor_restrict_unprivileged_userns=1` blocks
// Chromium's namespace sandbox. Without this, Playwright injects
// `--no-sandbox` as a fallback and Chromium renders an "unsupported flag"
// infobar on every headed run. Pointing at Google Chrome's SUID helper
// (installed via the google-chrome-stable .deb) restores the sandbox —
// Chromium's docs rank this as the safest of the three workarounds
// (https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md).
//
// Skipped under CI: the GitHub runner image ships the
// `/opt/google/chrome/chrome-sandbox` binary but without the required
// `chown root && chmod 4755`, so Chromium aborts on launch ("SUID
// sandbox helper binary was found, but is not configured correctly").
// CI runs headless where the infobar is irrelevant anyway, so falling
// through to Playwright's default `--no-sandbox` launch is correct.
const SUID_SANDBOX = '/opt/google/chrome/chrome-sandbox';
const USE_SUID_SANDBOX = !process.env.CI && fs.existsSync(SUID_SANDBOX);
if (USE_SUID_SANDBOX) {
  process.env.CHROME_DEVEL_SANDBOX = SUID_SANDBOX;
}

/**
 * Default auth storage path — owner role. Must match
 * `STORAGE_STATES.owner` in e2e/auth.setup.ts. Declared here as a
 * literal (not imported from the setup file) so projects can reference
 * it without pulling a .ts source file into the config's resolution.
 * Specs that need a different role import `STORAGE_STATES` from
 * auth.setup.ts and set `test.use({ storageState: STORAGE_STATES.<role> })`.
 */
const STORAGE_STATE = path.resolve(__dirname, 'e2e/.auth/owner.json');

/**
 * Tests that create persistent data in the shared database.
 *
 * These must run serially (single worker) to prevent cross-test
 * contamination: management-flows creates customers/projects/users,
 * import-export-flows imports records, kanban-flows asserts on
 * aggregate counts that break if another test inserts rows mid-run.
 *
 * Read-only tests (failure-paths, app-shell, startup,
 * permission-visibility) run in parallel in a separate project
 * that completes before this one starts.
 */
const MUTATING_TESTS =
  // `activity-dock\.spec` is anchored to the file extension so it matches
  // only the mutating activity-dock spec (AC-833) — NOT `activity-dock-visibility`
  // (AC-638), which is read-only and must stay in the `chromium` project.
  /kanban-flows|management-flows|import-export-flows|data-exchange|archive-flows|activity-feed|notification-rules|activity-recipient-scope|activity-dock\.spec|push-permission|attachment-upload|papierkorb|daten-jobs|project-lifecycle-multi-user|attachment-lifecycle-multi-user|attachment-zip|realtime-after-fresh-login|session-end-idle|invoices|company-profile|stale-write/;
const ZIP_DOWNLOAD_TESTS = /attachment-zip\.spec\.ts/;
const DEMO_TESTS = /demo-.*\.spec\.ts/;
const DEMO_MOBILE_TESTS = /demo-.*\.mobile\.spec\.ts$/;

// Theme the demo recordings render in. The seeded users store
// `theme-preference: 'system'`, so the app follows `prefers-color-scheme`,
// which the `demo`/`demo-mobile` projects pin here via `use.colorScheme`.
// Default to light — what most users run — and set `DEMO_COLOR_SCHEME=dark`
// to record the dark theme instead. Validated so a typo fails the run rather
// than silently recording the wrong theme.
const DEMO_COLOR_SCHEME = ((): 'light' | 'dark' => {
  const v = process.env.DEMO_COLOR_SCHEME ?? 'light';
  if (v !== 'light' && v !== 'dark') {
    throw new Error(`DEMO_COLOR_SCHEME must be "light" or "dark", got "${v}"`);
  }
  return v;
})();

export default defineConfig({
  // For dev-server-loopback.spec.ts: with several `webServer` entries Playwright
  // does not hand their settings to the tests.
  metadata: { apiPort: E2E_API_PORT },
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // A retry turns a flake green and hides it. A flake fails the nightly and is
  // triaged like any red (docs/testing/e2e-triage.md).
  retries: 0,
  // CI: 2 workers; setup and chromium-mutating pin their own 1. The 4-vCPU
  // runner also hosts the app, Postgres and the storage emulator; 4 workers measured no
  // faster (#1331).
  workers: process.env.CI ? 2 : undefined,
  reporter: 'html',
  use: {
    baseURL: E2E_BASE_URL,
    // Stored-screenshot baselines were dropped as brittle (ADR-0014).
    // `retain-on-failure` captures a full trace on any failing run so the
    // failure can be inspected via `npx playwright show-trace <zip>`
    // without needing a retry to trigger.
    trace: 'retain-on-failure',
    // Re-enable Chromium's sandbox only when the SUID helper is available
    // (Playwright disables it by default). See the CHROME_DEVEL_SANDBOX
    // block above for the Ubuntu 24.04 AppArmor context.
    launchOptions: {
      chromiumSandbox: USE_SUID_SANDBOX,
    },
  },
  projects: [
    // 1. Setup — reseed database, authenticate once per role, save four
    //    storage-state files. `fullyParallel: false` + `workers: 1` keep
    //    the reseed → per-role logins order — otherwise the logins race
    //    the TRUNCATE CASCADE and hit `Ein interner Fehler` from the
    //    dev server mid-truncate.
    {
      name: 'setup',
      testMatch: /.*\.setup\.ts/,
      fullyParallel: false,
      workers: 1,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
      },
    },

    // 2. Read-only tests — safe to parallelize. These never INSERT
    //    rows, so they can't interfere with each other's assertions.
    {
      name: 'chromium',
      dependencies: ['setup'],
      testIgnore: [/smoke\.spec\.ts/, /.*\.setup\.ts/, MUTATING_TESTS, DEMO_TESTS],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
        storageState: STORAGE_STATE,
      },
    },

    // 3. Mutating tests — serial, single worker. Depends on chromium so
    //    read-only specs finish before mutations begin; prevents race
    //    conditions where a mutating test changes DB state while a
    //    read-only assertion is still evaluating.
    {
      name: 'chromium-mutating',
      dependencies: ['chromium'],
      testMatch: MUTATING_TESTS,
      fullyParallel: false,
      workers: 1,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
        storageState: STORAGE_STATE,
      },
    },

    // 4. Smoke test — unauthenticated login round-trip. Runs after
    //    mutating tests so user deactivation/reactivation has settled.
    {
      name: 'smoke',
      dependencies: ['chromium-mutating'],
      testMatch: /smoke\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
      },
    },

    // 5. Demo recordings — opt-in only. The projects are omitted from
    //    the config entirely unless PLAYWRIGHT_RUN_DEMO is set, so a
    //    bare `npx playwright test` (locally or in CI) does not pick
    //    them up. They depend on `setup` so the e2e DB/bucket is seeded
    //    with the realistic snapshot before recording. Run with:
    //      npm run demo
    //    or directly:
    //      PLAYWRIGHT_RUN_DEMO=1 npx playwright test --project=demo --project=demo-mobile
    //
    //    `demo` records the desktop layout; `demo-mobile` emulates a real
    //    phone (Pixel 7, 412×839 — below the 768 px md breakpoint, so the
    //    genuine mobile shell renders, not a squished desktop). The two
    //    projects partition the specs by filename: `demo-mobile` takes the
    //    `*.mobile.spec.ts` segments, `demo` takes the rest (it ignores the
    //    mobile ones). Each spec yields exactly one clip, in its own viewport.
    ...(process.env.PLAYWRIGHT_RUN_DEMO
      ? [
          {
            name: 'demo',
            dependencies: ['setup'],
            testMatch: DEMO_TESTS,
            // Mobile segments (*.mobile.spec.ts) record under demo-mobile only.
            testIgnore: [DEMO_MOBILE_TESTS],
            use: {
              ...devices['Desktop Chrome'],
              viewport: { width: 1920, height: 1080 },
              video: { mode: 'on' as const, size: { width: 1920, height: 1080 } },
              colorScheme: DEMO_COLOR_SCHEME,
            },
          },
          {
            name: 'demo-mobile',
            dependencies: ['setup'],
            testMatch: DEMO_MOBILE_TESTS,
            use: {
              ...devices['Pixel 7'],
              video: { mode: 'on' as const, size: { width: 412, height: 839 } },
              colorScheme: DEMO_COLOR_SCHEME,
            },
          },
        ]
      : []),

    // 6. Firefox — opt-in only, kept out of CI to spare it a second browser
    //    install. Runs the ZIP download spec, whose streamed save through
    //    the Service Worker differs per engine. Run before shipping a
    //    change to that path (`npx playwright install firefox` once):
    //      PLAYWRIGHT_RUN_FIREFOX=1 npx playwright test --project=firefox
    ...(process.env.PLAYWRIGHT_RUN_FIREFOX
      ? [
          {
            name: 'firefox',
            dependencies: ['setup'],
            testMatch: ZIP_DOWNLOAD_TESTS,
            fullyParallel: false,
            workers: 1,
            use: {
              ...devices['Desktop Firefox'],
              viewport: { width: 1920, height: 1080 },
              storageState: STORAGE_STATE,
            },
          },
        ]
      : []),
  ],
  /**
   * Playwright spawns its own dev server + backend on ports separate
   * from the developer's local `npm run dev`, and points the backend
   * at a dedicated `projekt_manager_e2e` database. This prevents the
   * long-standing flakiness that arose when the developer was browsing
   * live data while Playwright's setup spec issued `TRUNCATE CASCADE`
   * against the same database — race conditions there surfaced as
   * sporadic visible-data drift and login failures.
   *
   * The E2E database must exist ahead of time. The auth.setup reseed
   * creates the schema via `migrate(db, …)` before the first login.
   *
   * `reuseExistingServer: false` means the devex cost is one vite +
   * one fastify per run; the gain is a reliable, deterministic suite.
   */
  webServer: [
    {
      // First, so that waiting for other runs (#1441) does not count towards
      // the start timeout of the servers below. A single spec waits too: it
      // starts the same servers.
      name: 'queue',
      command: `scripts/hold-test-queue.sh ${process.pid}`,
      wait: { stdout: /held/ },
      timeout: QUEUE_TIMEOUT_MS,
    },
    {
      command: 'npm run dev:e2e',
      // Probe the backend via vite's /api proxy so readiness covers BOTH
      // processes started by `concurrently` — vite on E2E_VITE_PORT and
      // fastify on E2E_API_PORT. Polling just the Vite root only waits for
      // vite: the proxy answers with a 502 while fastify is still migrating +
      // seeding, and Playwright has happily started firing tests against a
      // backend that is not yet listening. That raced the first login in
      // auth.setup.ts (the others passed because fastify finished while
      // owner's 15 s timeout was still running). `/api/health` returns
      // 2xx only when the DB, storage, and fastify are all up, which is
      // exactly the pre-test invariant the setup tests assume.
      url: `${E2E_BASE_URL}/api/health`,
      reuseExistingServer: false,
      // 2-minute budget covers vite's first-time dep prebundle on a
      // cold node_modules/.vite cache; the default 60 s was tight enough
      // that a slow disk + canvas install could push us past it.
      timeout: 120_000,
      env: {
        // Fastify defaults to 3000 and vite to 5173 in `npm run dev`; the
        // e2e ports default to 3100/5174 (override with E2E_API_PORT /
        // E2E_VITE_PORT in .env) so a long-running `npm run dev` can keep
        // running alongside `npx playwright test`.
        PORT: String(E2E_API_PORT),
        VITE_DEV_PORT: String(E2E_VITE_PORT),
        VITE_API_PROXY_TARGET: `http://localhost:${E2E_API_PORT}`,
        DATABASE_URL: E2E_DATABASE_URL,
        STORAGE_BUCKET: E2E_STORAGE_BUCKET,
        BINARY_AGE_RECIPIENT: E2E_BINARY_RECIPIENT,
        BINARY_AGE_IDENTITY_PATH: E2E_BINARY_IDENTITY_PATH,
        BINARY_AGE_RETIRED_RECIPIENTS: '',
        TAKEOUT_STAGING_DIR: E2E_TAKEOUT_STAGING_DIR,
      },
    },
  ],
});
