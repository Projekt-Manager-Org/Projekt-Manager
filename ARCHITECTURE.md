# Architecture

The high-level entry point to the implementation: where things live and how they fit together. Detail lives in the code, the [spec](docs/spec/index.md) and the [ADRs](docs/adr/index.md); this file links to it rather than restating it.

`AC-NNN` references throughout point to numbered Acceptance Criteria in [verification.md §15](docs/spec/verification.md#15-acceptance-criteria).

## Contents

- [Tech Stack](#tech-stack)
- [Architecture Overview](#architecture-overview)
- [Module Map](#module-map)
  - [Directory Detail](#directory-detail)
  - [Directory Notes](#directory-notes)
  - [Configuration Files](#configuration-files)
- [Request Lifecycle](#request-lifecycle)
- [API Surface](#api-surface)
- [Permission Gating](#permission-gating)
- [How to Extend](#how-to-extend)
  - [Adding a new entity](#adding-a-new-entity-eg-supplier)
  - [Adding a new view](#adding-a-new-view-eg-worker-view)
  - [Adding a new API endpoint](#adding-a-new-api-endpoint)
  - [Adding a new workflow state](#adding-a-new-workflow-state)
  - [Adding a new SSE event](#adding-a-new-sse-event)
  - [Seeding modes](#seeding-modes)
- [Infrastructure](#infrastructure)
  - [CI/CD Pipeline](#cicd-pipeline)
- [Attachments Module](#attachments-module)
- [Realtime Invalidation](#realtime-invalidation)
- [Invoices Module](#invoices-module)
- [Design Decisions (Not ADR-Worthy)](#design-decisions-not-adr-worthy)
- [Links](#links)

---

## Tech Stack

| Technology   | Version       | Purpose                                                                                                                                 | Docs                                                                |
| ------------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| TypeScript   | 6.0           | Language (strict, shared client+server)                                                                                                 | [typescriptlang.org](https://www.typescriptlang.org/)               |
| React        | 19            | UI rendering                                                                                                                            | [react.dev](https://react.dev/)                                     |
| Vite         | 8             | Dev server, bundler, HMR                                                                                                                | [vite.dev](https://vite.dev/)                                       |
| Zustand      | 5             | Client-side state management                                                                                                            | [zustand](https://github.com/pmndrs/zustand)                        |
| React Router | 8             | Client-side routing                                                                                                                     | [reactrouter.com](https://reactrouter.com/)                         |
| Fastify      | 5             | HTTP server and API framework                                                                                                           | [fastify.dev](https://fastify.dev/)                                 |
| Drizzle ORM  | 0.45          | Type-safe SQL, schema, migrations                                                                                                       | [orm.drizzle.team](https://orm.drizzle.team/)                       |
| PostgreSQL   | 17            | Relational database                                                                                                                     | [postgresql.org](https://www.postgresql.org/)                       |
| Backblaze B2 | S3-compatible | Object/file storage (prod) — versioning + Compliance Object Lock; binaries and DB backups, one bucket each                              | [backblaze.com/b2](https://www.backblaze.com/b2/cloud-storage.html) |
| Silo         | S3-compatible | Object/file storage emulator (dev/CI) — a MinIO fork ([ADR-0022](docs/adr/0022-binary-storage-b2-compliance-object-lock.md#amendments)) | [pgsty/silo](https://github.com/pgsty/silo)                         |
| Caddy        | 2             | Reverse proxy, automatic HTTPS                                                                                                          | [caddyserver.com](https://caddyserver.com/)                         |
| Vitest       | 4             | Unit and component tests                                                                                                                | [vitest.dev](https://vitest.dev/)                                   |
| Playwright   | 1.60          | End-to-end tests                                                                                                                        | [playwright.dev](https://playwright.dev/)                           |
| lychee       | 0.24          | Markdown link + anchor resolution in CI                                                                                                 | [lychee](https://github.com/lycheeverse/lychee)                     |

Stack decisions are recorded in ADRs: [ADR-0002](docs/adr/0002-tech-stack-typescript-react-vite-zustand.md) (frontend), [ADR-0003](docs/adr/0003-deployment-infrastructure-vps-docker-compose-github-actions.md) (infra), [ADR-0004](docs/adr/0004-backend-stack-fastify-drizzle-node-postgres.md) (backend).

---

## Architecture Overview

Seven responsibility layers. Dependency flows left-to-right only, never reversed. The split on the server between **Services** and **Routes** is load-bearing — routes never touch repositories or db/schema directly; they delegate to services. This meets the kickoff's separation of concerns ([architecture.md §11](docs/spec/architecture.md#11-external-constraints)).

```
  config  <--  domain  <--  storage  <--  services  <--  routes
                        <--  state   <--  ui

  src/config/         src/domain/    src/server/repositories/   src/server/services/   src/server/routes/
  src/server/config/                 src/server/storage/                               src/server/middleware/
                                     src/server/db/                                    src/state/
                                                                                       src/ui/
```

- **Config** and **Domain** are shared: both server and client import them; `src/server/config/` is Config's server-only part.
- **Storage**, **Services**, **Routes** run server-side only.
- **State**, **UI** run client-side only. UI dispatches through State and never imports the API client (`src/api/`).
- **Server-shared leaves** — `src/server/sse/`, `errors.ts`, `password.ts`, `staticRoot.ts`, `format-error-chain.ts`, `logger.ts` — import only `src/config/`, Domain and `format-error-chain.ts`; Services and Routes import them. `format-error-chain.ts` imports nothing and `logger.ts` only that, so `config/`, `db/` and `storage/` may import them too (`SERVER_IMPORT_ZONES`).

**Enforcement**: `no-restricted-imports` zones in [`eslint.config.js`](eslint.config.js) fail lint on any import against the arrows (e.g. `src/ui/**` → `src/server/**`, routes → repositories). Routes may type-import `Database` from `src/server/db/connection`. Every other `src/server/` directory but `seed/`, and each server-shared leaf, imports only its allowlist (`SERVER_IMPORT_ZONES`) and packages; type-only imports are exempt. `routes/`, `seed/` and the other root files (app assembly, entry point, schedulers) sit on top. `local/no-direct-db-access` ([`eslint-rules/`](eslint-rules/)) fails lint on database access in `src/server/` outside `repositories/` and the exemptions named in `eslint.config.js`, and on a repository handing out a table; no inline comment may disable it. Its suppression baseline, `eslint-suppressions.json`, is empty, and `scripts/check-eslint-suppressions.sh` fails CI on any new entry; `scripts/check-db-access-coverage.mjs` fails CI on any other exemption.

---

## Module Map

Each `Owns` cell is a one-line summary. Below it, [§ Directory Detail](#directory-detail) carries the file list for the directories where the set of files _is_ the architecture, and [§ Directory Notes](#directory-notes) carries what a filename cannot tell you about the rest.

| Directory                      | Owns                                                                                                                                                      | Must NOT                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `src/config/`                  | Deployment-tunable constants and catalogs. Every `[C]` value is indexed in [§ Configuration Files](#configuration-files).                                 | Import anything outside `src/config/`                                     |
| `src/domain/`                  | Framework-free types and pure rules: transitions, lateness, dates, envelopes, image pipeline.                                                             | Import from state, API, storage, or UI                                    |
| `src/server/config/`           | Env validation (Zod), centralized policy constants (auth, rate limits, storage), VAPID key material, the common-passwords list.                           | Contain business logic or import from layers above                        |
| `src/server/db/`               | Drizzle schema, connection, SQL migrations and their hand-written parts (`baseline/`), named constraints (`constraints.ts`).                              | Contain business logic                                                    |
| `src/server/services/`         | Business logic orchestration — one service per entity, plus the audit, backup, notification, attachment, key-envelope, invoice and takeout subsystems.    | Know about HTTP, Fastify, or request objects; query the database directly |
| `src/server/services/invoice/` | The EN 16931 e-invoicing core (ADR-0026) — Factur-X builder, PDF/A-3 drawer, payload crypto, XSD validation.                                              | Know about HTTP, Fastify, or request objects                              |
| `src/server/repositories/`     | Database queries, one module per entity or database-wide operation (export, load, backup), plus the role-based read-scope predicates.                     | Know about HTTP or contain business rules; export a table                 |
| `src/server/storage/`          | S3 client, presign / upload / download / hide / restore ops, boot-time safety probes.                                                                     | Import from services, middleware or routes                                |
| `src/server/middleware/`       | Cookie parsing, session auth, request decoration.                                                                                                         | Contain route handlers or business logic                                  |
| `src/server/routes/`           | Route definitions, request validation, response serialization.                                                                                            | Access repositories directly (must go through services)                   |
| `src/server/sse/`              | In-process SSE bus — typed pub/sub fan-out to subscribed connections.                                                                                     | Know about HTTP, Fastify, or request objects                              |
| `src/server/seed/`             | Seed data split per data class, loaded through `ImportService`.                                                                                           | Contain app logic; run in production                                      |
| `src/server/` (root files)     | App assembly, entry point, bootstrap, schedulers and reapers; the server-shared leaves (error factories, error formatter, password hashing, static root). | -                                                                         |
| `src/state/`                   | Zustand stores (one per domain slice), barrel re-export, client-side cache.                                                                               | Access the database or import server code                                 |
| `src/sse/`                     | Browser-side SSE primitive — `onSseEvent` over an `EventSource`.                                                                                          | Contain business logic or import server code                              |
| `src/api/`                     | Centralized API client, typed fetch wrappers.                                                                                                             | Contain business logic or UI concerns                                     |
| `src/hooks/`                   | Shared React hooks (transitions, routing, permission gating).                                                                                             | Contain API calls directly (must use stores)                              |
| `src/pwa/`                     | Web Push client plumbing (subscribe, permission prompt).                                                                                                  | Contain business logic; import server code                                |
| `src/sw/`                      | The one Service Worker (attachment decrypt-on-fetch, ZIP downloads, push, notice without a server), the page side of its downloads and messages.          | Contain business logic; import server code                                |
| `src/ui/`                      | React components, grouped by feature area.                                                                                                                | Contain business logic beyond dispatching to state                        |
| `src/test/`                    | Shared test setup, API test helpers, and seed fixtures.                                                                                                   | Be imported in production code                                            |

### Directory Detail

Entries are cited by partial path (`routes/auth.ts`), so the citation check (`scripts/check-doc-paths.sh`) resolves each in its own directory — a basename another directory later reuses cannot keep a dead entry alive.

#### `src/server/routes/`

- `routes/auth.ts` — login / logout / `me` / change-password; the only module that sets the session cookie
- `routes/users.ts` — user CRUD, deactivate / reactivate, admin password reset
- `routes/workers.ts` — the assignee pool, `project:read`-gated and limited to `{userId, displayName}`
- `routes/customers.ts` — customer CRUD
- `routes/projects.ts` — project CRUD, transitions, date edits, archive / restore / purge
- `routes/invoices.ts` — drafts, issue / cancel, server-decrypted PDF, ZIP export, year list (ADR-0026)
- `routes/company-profile.ts` — singleton `GET` + owner-only `PUT`
- `routes/audit.ts` — read-only list + get-by-id
- `routes/extract.ts` — LLM email-to-structured-data via OpenRouter (ADR-0016); whether extraction is configured
- `routes/notification-rules.ts` — notification rule CRUD (ADR-0023)
- `routes/push-subscriptions.ts` — Web Push subscribe / unsubscribe / registration status
- `routes/push.ts` — VAPID public key
- `routes/health.ts` — `GET /api/health`
- `routes/attachments.ts` — init / complete / delete / list / download-url / bulk-fetch
- `routes/project-messages.ts` — messages on a project: list, add
- `routes/project-unread.ts` — the caller's unread marks: list, end one
- `routes/storage-usage.ts` — global storage usage
- `routes/events.ts` — `GET /api/events`, the SSE channel (ADR-0025)
- `routes/export-jobs.ts` — server-side export job (ADR-0018/0024)

#### `src/server/services/invoice/`

The EN 16931 core (ADR-0026).

- `invoice/facturXmlBuilder.ts` — the embedded `factur-x.xml` (CII, Comfort profile)
- `invoice/pdfDrawer.ts` — the human-readable A4 body, written as a PDF/A-3 with the XML embedded
- `invoice/invoiceFonts.ts` — the embedded fonts (`src/server/services/invoice/fonts/`), read at boot; `?` for a character they lack
- `invoice/xsdValidator.ts` — validates every render against the bundled schemas in `src/server/services/invoice/xsd/`
- `invoice/payloadCrypto.ts` — AES-256-GCM envelope for the rendered PDF, wire-identical to the browser's
- `invoice/logoAsset.ts` — the brand logo for the PDF; never throws inside issuance
- `invoice/boilerplate.ts` — text the PDF and the XML share: per-tax-mode legal text, Abschlagsrechnung wording; CategoryCode

#### `src/server/` (root files)

- `server/app.ts` — app assembly (`buildApp()`)
- `server/start.ts` — entry point
- `server/bootstrap.ts` — first-run admin bootstrap
- `server/workflow-state-guard.ts` — boot refusal while a project, archived included, holds an unknown state (AC-96)
- `server/health.ts` — health probe
- `server/seed.ts` — seed orchestrator, delegates to `src/server/seed/`
- `server/password.ts` — `bcryptjs` wrapper; the 72-byte ceiling is in `src/server/config/password-policy.ts`
- `server/staticRoot.ts` — the one definition of `dist/` and `public/` on disk
- `server/staticCache.ts` — static file serving and its Cache-Control tiers
- `server/no-store-default.ts` — default `Cache-Control: no-store`; a route may set its own (AC-789)
- `server/deploy-preflight-cli.ts` — deploy-time config and storage checks (AC-230, AC-231)
- `server/periodicSweeper.ts` — shared factory behind the reaper and retention schedulers
- `server/session-reaper.ts` — session reaper (predates the factory)
- `server/audit-retention-scheduler.ts` — audit retention (ADR-0021)
- `server/attachment-orphan-reaper-scheduler.ts` — pending-attachment reaper
- `server/attachment-hidden-reaper-scheduler.ts` — hidden-attachment reaper
- `server/takeout-staging-reaper-scheduler.ts` — takeout staging reaper
- `server/threshold-monitor-scheduler.ts` — threshold monitor
- `server/bucket-orphan-prune-scheduler.ts` — bucket ↔ DB reconciliation (#169)
- `server/backup-runner.ts` — backup CLI: `schedule` / `run` / `drill` (ADR-0020)
- `server/errors.ts` — error factories returning `AppError`
- `server/error-handler.ts` — global error and 404 handlers
- `server/logger.ts` — the one logger, see Logging in [§ Design Decisions](#design-decisions-not-adr-worthy)
- `server/format-error-chain.ts` — the one way to turn an error into text: message, code and causes, without credentials (AC-620) and query parameters (#1428). The logger prints an error object without its query parameters. Reading `.message` off an error elsewhere fails lint (`ERROR_MESSAGE_READ` in `eslint.config.js`).

### Directory Notes

What a filename does not tell you. Not a file list.

**`src/config/`** — `sseEvents.ts` is the SSE event catalogue shared by server and client, not a tunable; `syntheticOrigin.ts` likewise pins the attachment Service Worker's path prefix for SW, SPA and server.

**`src/server/config/`** — `vapid.ts` derives the VAPID public key from the private one and auto-bootstraps it in dev.

**`src/server/services/`** — one service per entity, plus subsystems:

- `mutate.ts` — the single write path for audited tables (ADR-0021).
- `audit_log` itself is append-only below the services (AC-642; a user delete still clears `actor_id`, AC-567): triggers in `src/server/db/baseline/tail/60-audit-log-append-only.sql`. Rows leave only via `withAuditLogRemoval` (`src/server/db/auditLogRemoval.ts`) — retention, the dev seed, test fixtures. `scripts/check-audit-mutations.sh` pins the files that may insert one (`AUDIT_INSERT_SITES`).
- `services/events.ts` — the **domain** event bus (audit, notifications). Not the SSE pair `src/server/routes/events.ts` / `src/server/sse/`.
- `KeyEnvelopeService.ts` — the entire crypto perimeter on B2 ciphertext (ADR-0024).
- `backup.ts`, `backup-drill.ts`, `ephemeralPg.ts`, `backupStorage.ts`, `backupWorkDir.ts` — the Layer 2 backup pipeline (ADR-0020). Dumps are passed as files, never held in memory.
- `alarmSignal.ts` — sends one signal of the outside alarm; `serverSignal.ts` — when to send `server`. See Outside alarm in [§ Design Decisions](#design-decisions-not-adr-worthy).
- `freeSpace.ts` — refuses a job that needs more disk space than is free.
- `threshold-monitor.ts` — runs in `app`, not `backup`: the notification publisher binds there.
- `DataExchangeJobService.ts`, `takeout-export-builder.ts`, `takeout-export-runner.ts`, `takeout-archive-layout.ts`, `takeout-staging.ts`, `takeout-staging-reaper.ts`, `data-exchange-boot-reaper.ts` — the takeout subsystem. The archive is written in parts, never held in memory: running out of it takes the whole app down. Nor may it wait for the disk in the page cache, which counts too. Files are read several at once, limited by count and by size (`readAhead.ts`). `export-overview/` renders the archive's page with React, for its escaping (AC-912). A staged archive is plaintext: files are mode `0600`, in a `0700` folder, and a failed export deletes its own at once.
- `ImportService.ts` — loads an export's business data into an empty database. The seed uses it, and the test that an export is complete; a one-off recovery script starts from it ([DATA.md § Ways back](DATA.md#ways-back)). No route reaches it.
- Bulk download has **no** server-side orchestrator: the browser assembles the zip (ADR-0024). Absence is a decision.

**`src/server/repositories/`** — audited-table writes take a `MutatingDatabase`, which only `mutate()` and the named exemptions (`exemptFromAudit`) mint; `local/audit-write-gate` covers what `tsc` cannot see, raw SQL included (ADR-0021). `scope.ts` holds the role-based read-scope predicates (ADR-0019). `businessData.ts` is the export's snapshot read and the load into an empty database (ADR-0018). `dataExchangeJob.ts` holds the export jobs' queries; `DataExchangeJobService` keeps their state machine and terminal audit row.

**`src/server/seed/`** — `business.ts` seeds through `ImportService.import`. Only `src/test/api-helpers.ts` inserts users directly.

**`src/build/`** — Vite plugins. `brandAppShell.ts` brands `index.html` and generates the PWA manifest; `licenseNotices.ts` writes the licence notices of the bundled packages to `/licenses.txt` and fails the build when one has none. Modules here sit in the Vite config's import graph, and Vite's native config loader does no extension resolution — so their imports carry explicit `.ts` extensions.

**`src/ui/`** — `src/ui/detail/ProjectDetailPage.tsx` is the full page; `ProjectDetailPanel.tsx` is the quick-glance overlay on Kanban / Calendar.

### Configuration Files

Maps spec `[C]` markers (values that vary per deployment) to files. For how operator-supplied env vars are validated and what happens when one is missing, see [Design Decisions § Configuration boundary](#design-decisions-not-adr-worthy) below and [spec architecture.md §12](docs/spec/architecture.md#12-configuration-boundaries).

| What                                                                                | File                                   |
| ----------------------------------------------------------------------------------- | -------------------------------------- |
| App name, branding, footer brand line, brand accent (light + dark), logo asset path | `src/config/brandingConfig.ts`         |
| Color design tokens — primitive palette, semantic tokens, dark overrides            | `src/styles/tokens.css`                |
| Workflow states (labels, colors, order, when a project is late, collapse tiers)     | `src/config/stateConfig.ts`            |
| German UI and error strings                                                         | `src/config/strings.ts`                |
| Date and locale display settings                                                    | `src/config/localeConfig.ts`           |
| Password policy (min length, max bytes, blocklist)                                  | `src/server/config/password-policy.ts` |
| Nightly session end, rate limits                                                    | `src/server/config/index.ts`           |
| Role set and per-role permission matrix                                             | `src/config/permissions.ts`            |
| Per-view nav + route-guard rules (URL ↔ view ↔ access rule)                         | `src/config/routes.ts`                 |
| Backup-freshness thresholds (amber/red days for backup and drill)                   | `src/config/backupThresholds.ts`       |
| Threshold-monitor policy (storage warn band, hysteresis, sweep, re-notify)          | `src/config/thresholdMonitor.ts`       |
| Audit retention window (ADR-0021)                                                   | `src/config/auditRetention.ts`         |
| Audit action → German label map                                                     | `src/config/auditActionLabels.ts`      |
| Audit payload field → German label map                                              | `src/config/auditFieldLabels.ts`       |
| Audit list page size                                                                | `src/config/auditPageSize.ts`          |
| Notification event catalog + German labels (ADR-0023)                               | `src/config/notificationEvents.ts`     |
| Role keys (typed `AccountRoleKey` enum)                                             | `src/config/roleKeys.ts`               |
| Attachment caps (size, bulk), worker self-delete grace, reaper TTL                  | `src/config/attachmentConfig.ts`       |
| Attachment client pipeline params (photo, video and thumbnail size and quality)     | `src/config/attachmentPipeline.ts`     |
| Realtime SSE heartbeat interval (default 25 s, bounded 1 s–25 s)                    | `src/server/config/env.ts`             |
| Backup schedule, each backup followed by its drill                                  | `src/server/backup-runner.ts`          |
| Attachment link lifetime (presigned upload and download URLs)                       | `src/server/storage/client.ts`         |

---

## Request Lifecycle

```mermaid
sequenceDiagram
  participant U as React + Zustand store
  participant P as Caddy (prod) / Vite proxy (dev)
  participant R as Route
  participant S as Service
  participant D as Repository → Postgres
  U->>P: fetch /api/…
  P->>R: schema validation (422), then session (401) and permission (403) gates
  R->>S: delegate
  S->>D: domain rules, then query (audited writes via mutate())
  D-->>U: JSON response → store updates → React re-renders
```

**Client IP.** `request.ip` keys the login rate limiter and the audit trail, so Fastify trusts `X-Forwarded-For` only from `TRUSTED_PROXY_CIDRS` (the compose network); production refuses to start without it (`src/server/config/env.ts`).

---

## API Surface

Routes live in `src/server/routes/`, and `buildApp()` (`src/server/app.ts`) registers every one — `eslint.config.js` fails the build on a route mounted elsewhere, so generated artifacts see the whole surface.

- **Contract:** the ACs; permissions and error categories in [api.md](docs/spec/api.md). The HTTP API itself is internal, documented by the generated artifacts below.
- **Endpoint table and OpenAPI document** (generated, CI-checked): [docs/api/](docs/api/README.md).
- **Error codes:** `ERROR_CODES` in `src/server/errors.ts`, mirrored in [docs/api/ § Error Codes](docs/api/README.md#error-codes). Categories: [api.md §14.4.1](docs/spec/api.md#1441-error-categories).
- **Access model:** [§ Permission Gating](#permission-gating).

---

## Permission Gating

- **One matrix, two layers.** `src/config/permissions.ts` feeds server gates (`requirePermission`, 403) and UI affordances (`usePermission`). The server is authoritative. UI code asks for a permission, not a role — except the owner-only company profile ([api.md §14.3](docs/spec/api.md#143-authorization-rules)).
- **One exception:** `requireRole('owner')` on `PUT /api/company-profile` — the spec mints no `company_profile:*` key for a singleton.
- **Navigation:** `src/config/routes.ts` declares each view's access rule as data; nav, route guard and landing derive from it.
- **Data scoping is orthogonal** ([ADR-0019](docs/adr/0019-worker-data-scoping-repository-layer-predicate.md)): permissions grant the capability, `src/server/repositories/scope.ts` narrows the rows, and `project-read.ts` narrows a customer's fields on an archived project (AC-542). Every route a worker reaches is probed for it, or exempt with a reason, in `src/test/workerScopeGate.ts` (AC-767, AC-768); a self-test with planted routes proves the gate fails.
- Both matrices are mirrored in the spec and checked against the code ([§ Design Decisions](#design-decisions-not-adr-worthy), documentation drift guards).

---

## How to Extend

Common changes and where to look. The dependency direction in [Architecture Overview](#architecture-overview) is the only invariant. Conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

### Adding a new entity (e.g., Supplier)

**Pattern to copy**: the `Project` entity — read `schema.ts`, `types.ts`, the repo/service/route/store/UI chain for projects.

1. **Schema**: add the table in `src/server/db/schema.ts` (audit fields as on `projects`), then `npm run db:baseline` regenerates `0000_baseline.sql` — no incremental migrations ([ADR-0026](docs/adr/0026-invoices-immutability-and-zugferd.md)). SQL drizzle-kit cannot emit (extensions, seed rows, triggers) goes in `src/server/db/baseline/`. Existing databases: [recover-from-schema-change.md](docs/ops/recover-from-schema-change.md).
2. **Domain types**: add interface in `src/domain/types.ts`. Optional fields stay optional: the UI shows what a record has.
3. **Repository**: split by concern (`src/server/repositories/supplier-read.ts`, etc.), barrel re-export. Add a `toSupplier(row)` projection so Drizzle types don't leak upward.
4. **Service**: `src/server/services/SupplierService.ts`. Must not import `fastify` types ([§ Architecture Overview](#architecture-overview)).
5. **Routes**: `src/server/routes/suppliers.ts`, register in `app.ts`. Routes go through the service, never call repos directly.
6. **API client**: add a `supplierApi` block in `src/api/client.ts` (same shape as `projectApi`).
7. **State**: `src/state/supplierStore.ts` (model on `projectStore.ts`, optimistic updates with rollback).
8. **UI**: components under `src/ui/suppliers/`.
9. **Tests**: domain in `src/domain/__tests__/`, integration in `src/server/__tests__/` (copy `projects-crud.test.ts`, each describe block creating its own fixture as its #600 block does), component in the feature's own `__tests__/` (e.g. `src/ui/detail/__tests__/`).
10. **Seed**: extend the relevant loader under `src/server/seed/` (`seed/users.ts` for new user records; `business.ts` for customer/project-like entities that should flow through `ImportService`).
11. **Spec**: update `docs/spec/data-model.md`, `docs/spec/verification.md`; a new permission goes in `docs/spec/api.md §14.3`.

### Adding an endpoint

Every route keeps the security baseline ([spec §15.34](docs/spec/verification.md#1534-security-baseline)):

1. **Session** (protected routes): a valid, active session ([AC-574](docs/spec/verification.md#154-authentication)); the cookie is the only credential ([ADR-0005](docs/adr/0005-session-management-httponly-cookies.md), which also defines CSRF protection).
2. **Permission**: the key [api.md §14.3](docs/spec/api.md#143-authorization-rules) lists for the operation ([AC-576](docs/spec/verification.md#1521-role-scoping)); a worker-reachable route needs an entry in `WORKER_ROUTE_SCOPE` (`src/test/workerScopeGate.ts`).
3. **Input**: a route schema on body and params; an undefined field is refused ([AC-516](docs/spec/verification.md#1517-data-integrity)). Queries go through Drizzle's parameterized builders, never SQL assembled from input ([AC-787](docs/spec/verification.md#1534-security-baseline)); lint bans `sql.raw` outside tests, names go through `sql.identifier()`.
4. **Errors**: throw application errors (`src/server/errors.ts`); the handler keeps internals out of the response ([AC-783](docs/spec/verification.md#1534-security-baseline)).
5. **Rate limit**: only where the spec defines one ([AC-772](docs/spec/verification.md#154-authentication)).
6. **Caller-owned records**: derive the owner from the session ([AC-654](docs/spec/verification.md#1524-notifications)); an owner field in the body is an undefined field ([AC-516](docs/spec/verification.md#1517-data-integrity)).
7. **Passwords**: never logged or stored in plaintext ([AC-779](docs/spec/verification.md#1534-security-baseline), [AC-780](docs/spec/verification.md#1534-security-baseline)).
8. **Caching**: every response inherits `no-store` ([AC-789](docs/spec/verification.md#1534-security-baseline)); a route that hijacks the reply sets it on `reply.raw`; only a route serving no protected data sets its own policy.

### Adding a new view (e.g., Worker view)

**Pattern to copy**: `src/ui/kanban/KanbanBoard.tsx`, `src/state/projectStore.ts` (`getProjectsByState`), `src/config/routes.ts` (ROUTES table), `src/domain/types.ts` (`ViewMode` union).

1. Add view name to `ViewMode` in `src/domain/types.ts`.
2. Create component under `src/ui/<view>/`. Reads from `useProjectStore`, filters client-side.
3. Add an entry to `ROUTE_DEFINITIONS` in `src/config/routes.ts` with an `access` rule; for a landing view, add it to `LANDING_ORDER` (first match wins). Add its row to the spec's nav matrix ([ui/index.md §8.7.1](docs/spec/ui/index.md#871-views)) — `src/config/__tests__/routes.test.ts` fails until they agree.
4. Wire the component into the `VIEW_ELEMENTS` lookup in `src/App.tsx` so `<Routes>` knows what to render for the new key.
5. Tests: copy structure from `src/ui/detail/__tests__/ProjectDetailPage.test.tsx`.

Backend changes are usually not needed — the store exposes the full project list. If the view needs a query the store can't answer, add it to `projectStore.ts` (keeps the cache coherent) rather than a new store.

### Adding a new API endpoint

**Pattern to copy**: `src/server/routes/projects.ts`, `src/server/services/ProjectCrudService.ts`.

1. **Where**: extend an existing route file if it belongs to that entity/group; create a new one otherwise.
2. **Validation**: Fastify JSON Schema on the route (see `projects.ts`). Don't validate inside the handler. Close every object level with `additionalProperties: false` — undefined fields are refused ([AC-516](docs/spec/verification.md#1517-data-integrity)), and `unknown-body-fields.test.ts` fails on an open one. A no-input route declares no body schema; a body with fields is refused there too.
3. **Auth**: `requireSession(app, db)` once per plugin, `requirePermission('...')` per route; new keys go in `src/config/permissions.ts`. The endpoint table regenerates — no row to add by hand.
4. **Delegate to service**. Never call repos from a route ([§ Architecture Overview](#architecture-overview)).
5. **Errors**: factories from `src/server/errors.ts`, never a raw `Error`. Map DB constraint violations in the service against `src/server/db/constraints.ts` (pattern: `ProjectCrudService.createProjectWithClientId`).
6. **Register** in `src/server/app.ts`.
7. **Tests**: integration in `src/server/__tests__/` using `api-helpers.ts` (`startApp()`, `login()`, `authPost()`/`authGet()`). A route a worker reaches needs a `WORKER_ROUTE_SCOPE` entry in `src/test/workerScopeGate.ts` — CI fails without one.
8. **Spec**: an AC in `docs/spec/verification.md` for the observable outcome; a new permission in `docs/spec/api.md §14.3`.

### Adding a new workflow state

Most of the Kanban, calendar, and lateness rendering is genuinely config-driven. Three specific places still hardcode boundary-state literals and will need updating in addition to the config:

1. Update the state array in `src/config/stateConfig.ts` (name, type, color, late rule, collapse tier).
2. **Boundary states**: `src/domain/transitions.ts` hardcodes `'anfrage'` (first) and `'erledigt'` (terminal). Update them only if the new state takes the first or last position. `src/domain/plannedDates.ts` hardcodes `'abnahme'`, the first state that needs no planned dates (AC-924); update it only if the new state takes that place.
3. **Database constraints**: `src/server/db/schema.ts` has (a) a `status` column default of `'anfrage'` and (b) a `projects_valid_status` CHECK constraint that hard-codes all nine state literals. Adding, renaming or removing a state means regenerating the baseline (see the entity recipe), or the DB rejects the new state.
4. **Hardcoded test fixtures**: a couple of tests pin the full state list — grep for the state keys and update as needed.
5. Re-seed the database if existing data must be migrated to a new state (`SEED=force npm run dev`). A removed or renamed state still held by any project, archived included, makes start refuse (`src/server/workflow-state-guard.ts`).

This is not a zero-code-change operation.

### Adding a new SSE event

**Pattern to copy**: `INVOICE_CHANGED` — `src/config/sseEvents.ts`, `emitInvoiceChanged` in `src/server/sse/emitters.ts`, `src/state/invoiceSseSubscription.ts`.

1. Add the event constant to `src/config/sseEvents.ts` and to `SSE_EVENT_NAMES` — backs the `SseEventName` union and the coverage guard of step 3.
2. Add a typed `emitXChanged()` helper in `src/server/sse/emitters.ts`; call it post-commit from the mutation call site, never inside the transaction ([ADR-0025](docs/adr/0025-realtime-ui-invalidation-via-sse.md)). A catalog event without one fails `src/server/__tests__/sse-emitters-payload.test.ts`.
3. Add ≥1 client subscriber under `src/state/` via `onSseEvent` (`src/sse/client.ts`) — an emit-only event fails `src/state/__tests__/sseSubscriberCoverage.test.ts`.
4. Wire the subscription into the auth-gated `useEffect` in `src/App.tsx`, alongside the existing SSE subscriptions.
5. **Spec**: a view that starts refreshing live gets an AC in its feature's section; [verification.md §15.28](docs/spec/verification.md#1528-realtime-events) links them.

### Seeding modes

The seed loader (`src/server/seed.ts`) is controlled by environment:

- **Production** (`NODE_ENV=production`, also the default when unset): seeding is skipped entirely, whatever `SEED` says — `runStartupSeed` in `src/server/startupSeed.ts` (AC-764).
- **`SEED=false`** (default — see `src/server/config/env.ts` and `docker-compose.yml`): no seeding. Seeds never run without an explicit opt-in.
- **`SEED=true`**: loads seed data if the database is empty; no-ops if data already exists.
- **`SEED=force`**: wipes all data (database and bucket) and reloads from scratch. Use after schema changes or to refresh stale demo dates.

Run via `SEED=true npm run dev` (or `SEED=force` for a hard refresh) or set in `.env`.

---

## Infrastructure

```mermaid
flowchart LR
  browser([Browser]) -->|HTTPS| caddy
  subgraph VPS["VPS — docker-compose.yml"]
    caddy["caddy<br/>reverse proxy, DNS-01 TLS"] --> app["app<br/>Fastify: API + SPA"]
    app --> db[("db<br/>Postgres 17")]
    backup["backup<br/>scheduled backup + drill"] --> db
    backup -->|"health check"| caddy
  end
  app --> b2[("Backblaze B2<br/>attachments, invoices")]
  browser -.->|"presigned PUT/GET<br/>(ciphertext)"| b2
  backup -->|"age-encrypted dumps"| b2bk[("Backblaze B2<br/>backups")]
  backup -->|"signals"| alarm["Healthchecks.io<br/>outside alarm"]
```

| Service                   | Role                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `app`                     | API + SPA. A tmpfs holds the operator-loaded binary `age` identity; boot refuses without it (ADR-0024).                                         |
| `db`                      | Postgres 17 with page checksums (AC-366); upstream image plus Alpine's current fixes (`docker/db/Dockerfile`).                                  |
| `backup`                  | Encrypted B2 backups and restore drills on an in-process schedule (ADR-0020); sends the signals of the outside alarm. `backup` compose profile. |
| `caddy`                   | Reverse proxy; custom xcaddy build for DNS-01 ACME.                                                                                             |
| `storage`, `storage-init` | Storage emulator and its bucket bootstrap — dev/CI only (`docker-compose.storage-emulator.yml`); deployments use B2 (ADR-0022).                 |

`app` and `backup` run Node under Docker's init (`init: true`): Node as PID 1 leaves orphaned processes as zombies (#1246).

In `docker-compose.yml`, only `caddy` publishes a port, on the WireGuard address; `app` is reachable only through it. Every deployed environment runs the whole topology — a stack without the proxy or object storage is not a deployment.

Overlays: `docker-compose.dev.yml` (DB + storage for `npm run dev`), `docker-compose.storage-emulator.yml` (storage emulator for dev and CI).

### CI/CD Pipeline

```mermaid
flowchart LR
  pr([PR]) --> lint & shard["check-shard ×2"] & docker["docker<br/>build, push by digest,<br/>secret scan, smoke"]
  shard --> check
  lint & check & docker --> publish["publish<br/>tag digests"]
  publish --> queue["merge queue<br/>same jobs on main + PR,<br/>publish names sha-commit"] --> merge([fast-forward main])
  merge -->|push| resolve{"sha-commit<br/>on GHCR?"}
  resolve -->|yes| promote["promote<br/>point main at sha-commit"]
  resolve -->|"no: lint + check"| promote
  promote --> scan["scan<br/>every deployed image<br/>at sha-commit"]
  scan -.->|"requires the push run green"| deploy["scripts/deploy.sh<br/>manual, on the VPS"]
```

- **Build once, promote on merge** ([ADR-0011](docs/adr/0011-build-images-in-ci-distribute-via-ghcr.md)): the scanned and smoked image is the deployed one; later stages only re-tag. The push run re-tests and rebuilds only when the queue's `sha-<commit>` set is missing.
- **Deploy is manual and pull-based** ([ADR-0012](docs/adr/0012-manual-pull-based-deploy-over-wireguard.md), [manual-deploy.md](docs/ops/manual-deploy.md)).
- **Outside the merge gate:** `e2e.yml` (nightly: Playwright, and an export of 50,000 photos and 100 videos in the app's production limits — a green PR does not imply either is green), `security-scheduled.yml` (nightly OSV sweep), `inventory-scan.yml` (Trivy + Grype over every deployed image: nightly, and from the push run on `sha-<commit>`, which `deploy.sh` requires green), `renovate-health.yml` (nightly: Renovate running, queue moving), `deploy-pending.yml` (a `deploy-asap` merge opens or extends a _Deploy pending_ issue), `docker-host-advisories.yml` (nightly: an issue per upstream advisory above MEDIUM/LOW for a pinned Docker host package), `lifecycle-reminders.yml` (weekly: an issue per quarterly lifecycle review and per exception file and date about to expire), `notify.yml` (assigns on red; a `ci-red` issue for `main` listing each red run's failed steps and error annotations), `cache-cleanup.yml`, `ghcr-retention.yml`.
- Per-job rationale lives in the comments of each workflow under `.github/workflows/`.

---

## Attachments Module

Contract: [data-model.md §5.13](docs/spec/data-model.md#513-attachment), [verification.md §15.26](docs/spec/verification.md#1526-attachments). Design: [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md) (client-side encryption, trust model), [ADR-0022](docs/adr/0022-binary-storage-b2-compliance-object-lock.md) (versioned bucket, Compliance lock — nothing destroys a version).

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as app
  participant S as B2
  B->>B: re-encode + thumbnail (photo, video), AES-GCM encrypt (fresh DEK per blob)
  B->>A: init (DEK, plaintext sizes)
  A->>A: wrap DEK with the operator's age recipient, row "pending"
  A-->>B: header per object (length ‖ wrapped DEK)
  B->>A: sign (MD5 of header ‖ ciphertext)
  A-->>B: presigned PUT, expiring before the pending row is reaped
  B->>S: PUT header ‖ ciphertext
  B->>A: complete
  A->>S: HEAD size, ranged GET — header matches the row?
  A->>A: row "ready", audit attachment:add
  Note over B,S: Download: the Service Worker intercepts /encrypted-storage/*, gets a presigned GET + unwrapped DEK, decrypts in the browser
```

Attachment upload and download never pass file bytes through the app: ciphertext travels between the browser and B2 over presigned URLs. The server-side byte paths are the export build and the invoice PDF.

| Concern                                                                | Where                                                                                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Client re-encode, thumbnail, EXIF                                      | `src/domain/imagePipeline.ts`, parameters in `src/config/attachmentPipeline.ts`                             |
| Videos: shrinking and thumbnail with Mediabunny (WebCodecs), on demand | `src/domain/videoPipeline.ts`, `src/domain/videoProcessing.ts`                                              |
| Files that never arrived, remembered in the browser (AC-875, AC-876)   | `src/state/unfinishedUploadStore.ts`                                                                        |
| At most two uploads at a time (#1552)                                  | `src/state/uploadTurns.ts`                                                                                  |
| Transfer to storage with progress; one that hangs is lost (AC-917)     | `src/state/storagePut.ts`, `src/state/uploadStall.ts`                                                       |
| Uploads that lost the connection wait for it (AC-968)                  | `src/state/uploadConnection.ts`                                                                             |
| Upload bar on every view (AC-916, AC-832, AC-968)                      | `src/ui/layout/UploadBar.tsx`                                                                               |
| State machine `pending → ready ↔ hidden`, bulk fetch                   | `src/server/services/AttachmentService.ts`                                                                  |
| DEK wrap / unwrap                                                      | `src/server/services/KeyEnvelopeService.ts`                                                                 |
| Decrypt-on-fetch and push, one Service Worker                          | `src/sw/index.ts`                                                                                           |
| ZIP download, batched and streamed to disk through the SW              | `src/state/attachmentZipDownload.ts`, `src/sw/streamDownload.ts`, `src/sw/streamDownloadHandler.ts`         |
| Storage client; internal vs browser-facing endpoint                    | `src/server/storage/client.ts`                                                                              |
| How long the app waits for the storage (AC-965)                        | `STORAGE_CONFIG` in `src/server/config/index.ts`                                                            |
| Self-describing objects; DB-less recovery (AC-439, AC-441)             | `src/domain/objectBody.ts`, `src/server/storage/objectMetadata.ts`, `src/server/services/recoverObjects.ts` |
| Boot probes: bucket shape, credential capability, `age` identity       | `src/server/storage/safety.ts`, `src/server/storage/binaryIdentity.ts`                                      |
| No version-destroying delete anywhere (ADR-0022)                       | `src/server/__tests__/storage-architecture-detector.ts`                                                     |
| Pending-row reaper                                                     | `src/server/services/attachment-orphan-reaper.ts`                                                           |
| Boot reconcile: `ready` rows over hidden content → Papierkorb (AC-802) | `src/server/services/attachment-hidden-content-reconcile.ts`, `src/server/storage/keyHistory.ts`            |
| Storage usage — trigger-maintained side table                          | `project_storage_usage` in `src/server/db/schema.ts`; `src/server/services/StorageUsageService.ts`          |
| Envelope columns never reach the audit log (AC-240)                    | `AUDIT_EXCLUDED_FIELDS` in `src/server/db/schema.ts`, applied in `src/server/services/mutate.ts`            |
| Full-account export (server-side job)                                  | `src/server/services/takeout-export-runner.ts`                                                              |

## Realtime Invalidation

Contract: [verification.md §15.28](docs/spec/verification.md#1528-realtime-events); design: [ADR-0025](docs/adr/0025-realtime-ui-invalidation-via-sse.md). One SSE channel (`src/server/routes/events.ts`) carries payload-free invalidation hints; clients refetch.

- **Server:** in-process bus `src/server/sse/bus.ts`; one typed emitter per event in `src/server/sse/emitters.ts`, called post-commit. Every committed change to a project as the API returns it (the project, its workers, its customer, a user's name) emits `project_changed` once; every change of an export job emits `data_exchange_job_changed` once. `message_changed` follows a new message and, for the author's name it shows, a renamed or deleted user. `unread_changed` follows a user's unread marks: `src/server/services/notification-publisher.ts` adds one per recipient of an event, and viewing the project ends it (`src/hooks/useEndUnreadMark.ts`). A mark has a push's limits: a server that stops between the change and the publisher sets none.
- **Catalogue:** `src/config/sseEvents.ts`.
- **Client:** `src/sse/client.ts` (`onSseEvent`); stores subscribe and refetch. Which of several overlapping answers a store shows, also around a change of its own user: `src/state/answerOrder.ts`. A reconnect checks the session, then re-runs every handler; after a terminal close (a non-200 reconnect) the client checks until it gets an answer, then reopens. A connection that died silently is closed once the heartbeat stays away. A refetch left without an answer counts as another loss. While the page has lost the server, `src/state/connectionStore.ts` holds since when ([AC-969](docs/spec/verification.md#1528-realtime-events)). The check (`checkSession` in `src/state/authStore.ts`) itself shows the login screen, or the user whose session the browser holds by now ([AC-885](docs/spec/verification.md#154-authentication)).
- **Session end:** each heartbeat re-validates the stream's session through `AuthService`; an ended session's stream closes (`src/server/routes/events.ts`).
- **Shutdown:** closing the app ends every open stream, as `app.close()` would wait for them (`src/server/routes/events.ts`).

## Edit Concurrency

Contract: [data-model.md §6.4](docs/spec/data-model.md#64-concurrency), [AC-379](docs/spec/verification.md#1517-data-integrity), [AC-127](docs/spec/verification.md#1517-data-integrity). SSE refreshes views; `version` stops stale writes to customers, invoices and the company profile. Project edits stay last-write-wins ([AC-770](docs/spec/verification.md#1517-data-integrity)).

| Concern                                                                                                         | Where                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version` bump on every UPDATE (cascades, frozen excepted)                                                      | `*_version_bump` triggers in `src/server/db/baseline/tail/50-row-version.sql`                                                                              |
| Field validation; lock row; existence (archived counts as absent), state, version, then issuance rules (atomic) | `get*ForMutation` (`SELECT … FOR UPDATE`) in the repositories; the checks in the services                                                                  |
| `expectedVersion` route schema                                                                                  | `src/server/routes/expected-version.ts`                                                                                                                    |
| Every write route versioned or exempt, with a reason                                                            | `VERSION_CLASSIFICATION` in `src/test/versionClassificationGate.ts` — a new write route needs an entry; a planted unclassified route proves the gate fails |
| Client: start version, one write at a time                                                                      | Captured on form / dialog open by the editing component; `src/hooks/useInFlight.ts` serializes a form dialog's writes                                      |
| Create retried after a lost response: replay or `IDEMPOTENCY_CONFLICT`                                          | `createIdempotent` and the per-entity comparators in `src/server/services/idempotency.ts`; a create form holds its id in a ref, the message form per text  |

---

## Invoices Module

Contract: [data-model.md §5.15–§5.17](docs/spec/data-model.md#515-invoice-entity), [verification.md §15.30–§15.31](docs/spec/verification.md#1530-invoices). Design: [ADR-0026](docs/adr/0026-invoices-immutability-and-zugferd.md) (immutability, ZUGFeRD, libraries). Responsibility boundary: [Betriebsverantwortung](docs/compliance/betriebsverantwortung.md).

```mermaid
flowchart LR
  draft["draft<br/>editable"] -->|"issue — one transaction"| issued["issued<br/>frozen"]
  issued -->|cancel| storno["Stornorechnung<br/>sibling row"]
```

Issuing is one transaction; any failure, an XSD rejection included, rolls back the number too. Step order: the `src/server/services/InvoiceIssueService.ts` header; cancelling, the `InvoiceCancelService.ts` header. A rollback leaves the already-written PDF object behind as a bucket orphan for the orphan prune; its number was never issued. Issuances and cancellations run one after the other and take a DB connection only when it is their turn (`src/server/services/InvoiceTurns.ts`): each holds its connection while the PDF uploads, and a storage that does not answer must not empty the pool (AC-966). The numbers rely on the row lock, not on this queue. After commit, `invoice_changed` and, for a final invoice, `project_changed`.

| Concern                                                     | Where                                                                                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Route facade; issue; cancel                                 | `src/server/services/InvoiceService.ts`, `src/server/services/InvoiceIssueService.ts`, `src/server/services/InvoiceCancelService.ts` |
| Customer correction into open drafts                        | `src/server/services/draftRecipientCorrection.ts`                                                                                    |
| What a final invoice deducts for Abschlagsrechnungen        | `src/server/services/invoiceDeductions.ts`                                                                                           |
| Immutability backstop below the services                    | `invoices_enforce_immutability` and `invoices_block_delete` triggers in `src/server/db/baseline/tail/30-invoices-immutability.sql`   |
| Line and totals math — decimal (big.js)                     | `src/domain/invoice.ts`, `src/domain/money.ts`                                                                                       |
| Gapless number per `(year, kind)`                           | `invoice_sequence` in `src/server/db/schema.ts`                                                                                      |
| PDF/A-3 + Factur-X (drawer, fonts, XML, XSD, tax-mode text) | `src/server/services/InvoiceRenderer.ts`, `src/server/services/invoice/`                                                             |
| PDF/A-3 conformance (veraPDF) — tests only                  | `src/test/verapdf.ts`, image pinned in `docker-compose.verapdf.yml`                                                                  |
| EN 16931 business rules — tests only                        | `src/test/en16931Schematron.ts`, `src/test/en16931/`                                                                                 |
| Sound stored invoices (SQL rules) — tests only              | `expectSoundInvoices` in `src/test/invoiceRules.ts`; call it after tests that issue or cancel through the app                        |
| PDF storage — off the attachment API, locked                | `src/server/services/InvoiceBinaryService.ts`, `INVOICE_PDF_KEY_PREFIX` in `src/server/repositories/attachment.ts`                   |
| Bookkeeper bulk export                                      | `src/server/services/InvoiceExportService.ts`                                                                                        |
| Client stores                                               | `src/state/invoiceStore.ts` (per project), `src/state/invoiceListStore.ts` (`/rechnungen`)                                           |

Workers hold no `invoice:*` permission, so every invoice route refuses them (403, AC-576). The repository scope predicate ([ADR-0019](docs/adr/0019-worker-data-scoping-repository-layer-predicate.md)) stays as a backstop: empty set, or `OUT_OF_SCOPE` on one row.

---

## Design Decisions (Not ADR-Worthy)

- **Export format**: one zip archive holding a page to read, the attachment files, the data and a manifest ([data-model.md §5.8](docs/spec/data-model.md#58-export-archive)). There is no import ([ADR-0018](docs/adr/0018-data-persistence-and-recovery-layered-strategy.md)).
- **Project number**: free text, enforced only for uniqueness. The next one ([data-model.md §5.1](docs/spec/data-model.md#51-project-entity)) is derived from the stored projects on request, without a counter: unlike invoice numbers, it need not be gapless.
- **Site vs billing address**: `projects.siteAddress` (Baustelle) beside `customers.address` (Rechnung) — the standard ERP split; null means "at the billing address". No `addresses` table: no need for several per customer.
- **Bulk transitions**: not supported.
- **Theming**: components read semantic color tokens only; a theme is a set of semantic overrides keyed by `data-theme` on the document root. Palette values live in `src/styles/tokens.css`, the branding colors in `src/config/brandingConfig.ts`, state colors in `src/config/stateConfig.ts` — so a theme or a branding change never touches a component. `scripts/check-theme-tokens.sh` (CI `lint`) fails on a 6- or 8-digit hex color elsewhere under `src/`, and on a `var(--color-…)` that `tokens.css` does not define. Allowed text/surface token pairs meet WCAG AA contrast, 4.5:1: `TEXT_ON` in `src/styles/__tests__/themeContrast.test.ts` lists them and checks them in both themes; the same test checks that stylesheets paint text and backgrounds with tokens only. Whether a component keeps to the allowed pairs is not checked.
- **One DB role** (`pm`) serves app, backup and migrations. The integrity backstop is external (Compliance-locked backups and binaries on B2); a least-privilege split would only stop an attacker holding the app but not the host (#418). The role stays superuser: a non-superuser owner protects no data, and the shell or persistence superuser adds over SQL injection is cleared by the restore an injection requires anyway (#836).
- **Client-side routing**: a data router with one catch-all route (`src/router.tsx`), because only a data router can hold a navigation back (`useBlocker`); it loads no data. The views are `<Routes>` inside `App`. `src/config/routes.ts` is the single route table — URL, access rule, per-role landing; nav, guard and the views' page titles derive from it, landing from its `LANDING_ORDER`.
- **Escape-to-dismiss**: every Esc-closable surface registers on the LIFO `src/hooks/escapeStack.ts`, so only the topmost closes. A dialog uses `src/ui/common/useDialogA11y.ts`, which also manages its focus, or `src/hooks/useEscapeKey.ts`. No hand-rolled `keydown` listeners.
- **Dialog in-flight lock** ([AC-757](docs/spec/verification.md#1515-navigation-and-interaction)): a form dialog sends its change through `run` of `src/hooks/useInFlight.ts`, wraps its close handlers in `whenIdle`, and its content in `src/ui/common/LockFieldset.tsx`; div-based widgets hide while locked. A form left before the answer gets nothing back from `run`, which puts a failure in the mutation error banner ([AC-755](docs/spec/verification.md#1515-navigation-and-interaction)).
- **Unsaved input** ([AC-877](docs/spec/verification.md#1515-navigation-and-interaction)): a form passes its values to `src/hooks/useUnsavedInput.ts` and wraps its close handlers in `askFirst`; a field that saves when left uses `src/hooks/useFieldSavedWhenLeft.ts` with `src/ui/common/FieldSaveState.tsx` below it. Both register in `src/state/unsavedInput.ts`, the one place that `src/ui/common/LeaveGuard.tsx` (navigation, the router's only blocker), the sign-out and `beforeunload` ask. Running uploads survive a view change, so they ask apart from it, in `src/state/runningUploads.ts` ([AC-880](docs/spec/verification.md#1526-attachments)).
- **Form of a versioned record** ([AC-379](docs/spec/verification.md#1517-data-integrity)): its values live in `src/hooks/useFormValues.ts`, which keeps the user's entries when a newer version loads.
- **Form field names**: a visible label wraps its field or points to it by `htmlFor`; a field without one, such as an invoice line cell, takes an `aria-label`.
- **Menu close on outside click**: `src/ui/common/MenuBackdrop.tsx`, an invisible overlay, so one click closes the menu without activating what lies beneath (#130).
- **Double click on a button that closes** ([AC-950](docs/spec/verification.md#1515-navigation-and-interaction)): `src/ui/common/clickShield.ts`, one listener for the whole app. If the form or dialog around a clicked button goes away, an invisible layer covers everything until half a second after the click. It knows them by `<form>` and `role="dialog"`: a surface that closes by a button outside a form needs the role.
- **Logging** (#1589): the app, its background jobs and the backup runner's `run`, `drill` and `schedule` log through `src/server/logger.ts` (pino): one JSON object per line on stdout, with `level`, `time` and `msg`. `no-console` fails lint in `src/server/`, except the pre-flight CLI, which prints for the operator. A request logs one line, when it is answered or its connection is lost (`request aborted`); the event stream also logs when it opens. Its `reqId` is a UUID, the `correlation_id` of the audit entries it writes and the `X-Request-Id` of its response; a hijacked reply (the event stream) has none. The services of `docker-compose.yml` log to the host's systemd journal (`x-logging`, [server-setup.md § Phase 4](docs/ops/server-setup.md#phase-4----docker)), which keeps the lines of a replaced container; the dev overlay keeps Docker's log files. Request URLs are logged by the app and by Caddy, so a secret travels in the body, never in the URL.
- **Outside alarm** ([§15.36](docs/spec/verification.md#1536-outside-alarm)): nobody outside the VPN can ask the server, so it reports out to Healthchecks.io and silence is the alarm; the names, times and texts of the alarms are set there ([outside-alarm.md](docs/ops/outside-alarm.md)). The signals leave from the `backup` container, which goes on when the app is down. One setting, `ALARM_PING_URL`, holds the service's address with the ping key; the name of a signal is appended, so a further signal needs no further secret.
- **Errors**: `src/server/error-handler.ts` passes Fastify 4xx through as stable codes; an `AppError` keeps its own; a value its column cannot hold (SQLSTATE 22001 / 22003) becomes `VALIDATION_ERROR`, a backstop for a limit a route schema missed; any other 5xx or status-less error becomes `SERVER_ERROR`. A 5xx logs at `error`, a refusal below it ([AC-769](docs/spec/verification.md#156-deployment)). A failed push logs `push-failed` at `error` with its reason and event class, never the device's endpoint or keys nor the push text; an expired device (404/410) is removed, not logged (`src/server/services/notification-publisher.ts`). Every `pg.Pool` gets an error listener; uncaught errors log once and exit.
- **Configuration boundary** ([architecture.md §12](docs/spec/architecture.md#12-configuration-boundaries)): configuration is explicit — in the files of [§ Configuration Files](#configuration-files), never literals at use sites — and no layer assumes it lives in source, so a value can move to persisted company settings without restructuring.
  - A value the client also reads is a source constant, not an env var: an env override would reach only the server, and the client would enforce a different value.
  - Server and config code (`src/server/`, `src/config/`) reads the environment only through the schema's loader; `src/server/__tests__/no-raw-env-access.test.ts` scans for raw `process.env` reads, each allowlisted one with its reason.
  - `scripts/check-env-drift.sh` (CI `lint`) fails when the schema, `docker-compose.yml` and the operator-documented set (`.env.production.example`, `secrets.manifest.txt`) diverge, naming every divergent key; exclusions are listed in the script.
  - One catalog (`src/server/config/features.ts`) maps each optional feature to the values it requires; the boot manifest ([AC-230](docs/spec/verification.md#1527-configuration-and-feature-manifest)) and every feature gate decide from its `featureStatus()`. In development, `withDevVapidDefaults` fills the push values before both read them. In production, `checkBackupInProduction` (`src/server/config/env.ts`) requires the backup values from the same catalog ([AC-774](docs/spec/verification.md#1522-backup-and-recovery)). Deploy pre-flight: `src/server/deploy-preflight-cli.ts` ([AC-231](docs/spec/verification.md#1527-configuration-and-feature-manifest)).
- **Documentation drift guards** — each fails the build. The rule: generate what is expensive to repair by hand, or what a check would need the generator's machinery for anyway (the endpoint table: `buildApp()` route collection); check the rest.

A guard over a marked block fails, rather than passes, when its markers are missing.

| Kind                      | Guard                                                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Generated from code       | `docs/api/openapi.json` from the route schemas ([docs/api/ § OpenAPI Document](docs/api/README.md#openapi-document))                                                                                                                                                     |
| Generated from code       | The endpoint table in [docs/api/](docs/api/README.md), every column read off the route and its gates                                                                                                                                                                     |
| `CHECKED:` blocks vs code | Permission matrix (production roles only; every role classified production or test-only), nav matrix (rule, resolved roles, landing order), error codes — read via `src/test/checkedBlock.ts`                                                                            |
| Verified without a source | Cited files and functions (`scripts/check-doc-paths.sh`; exemptions per document, with a reason), cited sections (`scripts/check-section-citations.mjs`), links and anchors (`lychee.toml`, GitHub slugs, no network), AC traceability (`scripts/check-traceability.sh`) |

Prettier formats the whole repository (#361); its exceptions are in `.prettierignore`.

---

## Links

| Resource                        | Location                                           |
| ------------------------------- | -------------------------------------------------- |
| Product specification           | [docs/spec/](docs/spec/index.md)                   |
| Architecture Decision Records   | [docs/adr/](docs/adr/index.md)                     |
| Contributing guide and workflow | [CONTRIBUTING.md](CONTRIBUTING.md)                 |
| Data persistence and recovery   | [DATA.md](DATA.md)                                 |
| Vision and kickoff              | [docs/project/kickoff.md](docs/project/kickoff.md) |
