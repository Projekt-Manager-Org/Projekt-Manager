<!-- READ-ONLY for AI -->

# Contributing

For lists of category-specific conventions (spec, docs, code, tests, ARCHITECTURE.md) see review/conventions-\*.md

## Runtime Requirements

- Node.js (pinned in `.nvmrc`, enforced by `devEngines`) — use `nvm install`; after a bump see [local-dev.md § Common pitfalls](docs/ops/local-dev.md#common-pitfalls).
- npm (use the version bundled with that Node release — do not upgrade independently)
- `age` ≥ 1.4.0, in `/usr/bin`. If apt has an older one, install the release tarball as [install-age.sh](.github/actions/install-age/install-age.sh) does. Required from the first `npm run dev`, by integration/Playwright tests, and by every operator workflow.
- `python3-boto3` — `sudo apt install python3-boto3`. Required by the integration suite and `scripts/sync-vps-to-dev.sh`.
- `shellcheck` — `sudo apt install shellcheck`. Required by CI's `lint` job; `.husky/pre-push` warns if missing.

## Tech Stack

See [ARCHITECTURE.md § Tech Stack](ARCHITECTURE.md#tech-stack).

## Workflow

Steps happen in this order. Skipping or reordering must be flagged.
Reviews can be reduced after user confirmation: for a simple task, to one independent review of spec, tests, code and docs together, after step 9; for a trivial task, to the user’s review only. A security audit, if confirmed, always runs separately.
A review ends when a round finds nothing blocking. If the third round still reports blocking findings, stop and escalate to the user. Fixes made for a round's findings get a delta review, scoped to those fixes.
Steps can be skipped, after user confirmation, depending on the type of task. E.g. implementation defect starts at step 3 with a failing regression test; docs adjustments start at step 9. The decision on skipping and the confirmation required belong to step 0 (Plan).

0. **Plan** (_mandatory_) — review/conventions-*.md read, target defined (e.g. in an issue), workflow scope defined and confirmed by user. The current worktree/branch named after the [§ Branching strategy](#branching-strategy). A plan that puts content into a human-owned file (`READ-ONLY for AI`) says so; the user confirms it and makes the edits himself.
1. **Specification** — see review/conventions-spec.md. Only for scope approved in step 0. The PR body declares Spec change: wrong | silent | scope — `<reason>`; CI enforces it.
   1.a **Specification - refactor** — cleanup what the change made redundant/obsolete/wrong.
2. **Specification review** — independent reviewer verifies for adherence to review/conventions-spec.md. Violations are triaged, blocking ones resolved.
3. **Tests (failing)** — see review/conventions-tests.md
   3.a **Tests - refactor** — cleanup what the change made redundant/obsolete/wrong.
4. **Tests review** — independent reviewer verifies for adherence to review/conventions-tests.md. Violations are triaged, blocking ones resolved.
5. **Implementation** — see review/conventions-code.md
   5.a **Implementation - refactor** — cleanup what the change made redundant/obsolete/wrong.
6. **Tests passing** — repeat in the next steps when changes are made.
7. **Code quality review** — independent reviewer verifies for adherence to review/conventions-code.md. Violations are triaged, blocking ones resolved.
8. **Security audit** (conditional) — needs to be confirmed by user. See [§ Security audit](#security-audit).
9. **Documentation update** — see review/conventions-docs-general.md, review/conventions-architecture.md
   9.a **Documentation - refactor** — cleanup what the change made redundant/obsolete/wrong.
10. **Documentation review** — independent reviewer verifies for adherence to the conventions. Violations are triaged, blocking ones resolved.
11. **Commit** — group changes, including multiple files, in logical groups
12. **Open Findings** (_mandatory_) — list all open findings, including findings discovered during the workflow, even if unrelated. Each finding carries a triage call: **act** (in scope now), **track** (correctness, data integrity, security, compounding debt - with a realistic probability of affecting the project), or **drop** (everything else). Dropping a finding from a track category needs user confirmation that the threat is not realistic. A **track** finding names its tracker (an issue, or an entry in the epic) before the PR is opened. A defect fix names the step that should have caught the defect; a defect class seen a second time is tracked as the class, not per instance.

A block of work finishes in a pushed branch, PR open, CI green. Merging is done by the user. A PR changing what a scheduled workflow runs is dispatched on its branch before merge; a new or workflow_run workflow is exercised after merge.

### Security audit

The trigger question: **"Does this change affect how the system authenticates, authorizes, stores data, communicates externally, or exposes itself to the network?"** If yes — propose an audit. If no — skip.

## Testing

| Layer                | Command                                     |
| -------------------- | ------------------------------------------- |
| Unit + integration   | `npm run test`                              |
| Tier 1 backup verify | `npm run test:backup-roundtrip`             |
| E2E headless         | `npm run test:e2e`                          |
| E2E interactive      | `npx playwright test --ui --project=<name>` |
| Trace review         | `npx playwright show-trace <zip>`           |

**Parallel checkouts**: a second checkout on the same machine sets its own values in `.env`, with no tracked-file edits — `COMPOSE_PROJECT_NAME`, `APP_IMAGE_TAG`, `DB_HOST_PORT` + matching `DATABASE_URL`, `STORAGE_HOST_PORT` / `STORAGE_CONSOLE_HOST_PORT` + matching `STORAGE_ENDPOINT`, `E2E_API_PORT`, `E2E_VITE_PORT` — so `docker compose up -d` and `npx playwright test` run alongside the first checkout. `.env.example` documents them; defaults keep today's ports.

**E2E** runs nightly on main and on demand, not on PRs (e2e.yml). For changes to covered flows, run it on the branch before requesting merge.

**Visual quality**: before promoting to the real deployment, a timeboxed manual walk on staging over the slices the promotion touches, for minor flaws and inconveniences. Whatever blocks or misleads a user is a `[crit]` AC with a test ([ADR-0014](docs/adr/0014-ac-tier-system-critical-vs-design.md)).

**UI Mode gotcha**: pass `--project=<name>` explicitly — `chromium` for read-only specs (including `permission-visibility`), `chromium-mutating` for serial tests that mutate DB state, `smoke` for the unauthenticated boot check. Without an explicit project, the filter defaults hide everything but the `setup` login and the test tree appears empty.

**Integration prerequisites**: `docker compose up -d` — `npm run test` needs Postgres on `:5432` and the storage emulator (Silo) on `:9000`; Playwright needs those plus its dev server (defaults: Vite `:5174`, Fastify `:3100`; auto-started via `webServer` and overridable per checkout — see above). The dev `.env` sets `COMPOSE_FILE` so bare compose commands pick up the dev overlay triple. Close the MCP Chromium browser or limit workers before Playwright runs — the persistent MCP instance plus per-worker Playwright browsers OOM Chrome.

**`age` in `/usr/bin`**: integration setup and Playwright's `webServer` both shell out to `age-keygen` to generate a per-fork/per-run binary identity (ADR-0024) — see [§ Runtime Requirements](#runtime-requirements).

## Debugging

**Mobile DevTools.** Append `?debug=1` to any URL to mount [Eruda](https://github.com/liriliri/eruda) — a touch-friendly Console / Elements / Network panel for phones where attaching desktop DevTools is impractical. The flag persists in `localStorage`; clear with `?debug=0`. The Eruda chunk is dynamic-imported on demand, so unactivated sessions never download it.

## Code Style

- **German UI, English code.** All variable names, functions, types, and comments in English. User-facing labels in German, centralized in config.
- **One component per file.** File name matches the default export.
- **CSS Modules.** One `.module.css` per component. No inline styles for layout, no global CSS except a minimal reset.
- **No `any`.** TypeScript strict mode. Use proper types or `unknown`.
- **Imports.** Absolute from `src/` root where the bundler supports it, relative within the same module.
- **Quality gates are enforced by two git hooks plus CI.**
  - **pre-commit** (`.husky/pre-commit`)
  - **pre-push** (`.husky/pre-push`)
  - **CI** (`ci.yml`)
- **Formatters and linters are pinned exactly** in `package.json` (`prettier`, `eslint`, `typescript-eslint`, `vitest`). Their output gates CI, so a floating patch release can turn every PR red on code nobody touched. Bumps then arrive as their own PR carrying their own reformat.
- **Reformats are excluded from blame** via [`.git-blame-ignore-revs`](.git-blame-ignore-revs). Enable it once per clone — GitHub's blame view needs no setup:

  ```bash
  git config blame.ignoreRevsFile .git-blame-ignore-revs
  ```

## Branching Strategy

```
main                     always deployable
  └── <type>/<slug>      topic branch (e.g. fix/dev-static-fallback)
```

Short-lived topic branches off `main`, merged back via PR.

- **main**: Always deployable. Protected — every change lands via PR.
- **Topic branch**: `<type>/<short-slug>`, matching the commit type below. Branch off `main`, PR into `main`.

## Commit Conventions

[Conventional Commits](https://www.conventionalcommits.org/) format:

```
<type>: <short description>

[optional body]
```

PRs are squash-merged: the PR title becomes the commit subject on `main`, the PR body its message — the format applies to the PR title. Branch commits stay one logical change each; they are what reviewers read.

**Types**:

`feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `chore`

`(<scope>)` is optional and names the area.

One logical change per commit. Don't batch unrelated changes. Batch related changes.

A hand-written issue title uses the commit format of the change it asks for. Labels carry what a title cannot — see [§ Labels](#labels).

## Labels

`bug`, `spec`, `decision`, `blocked`, `security`, `deploy-asap`, `dependencies`, `ci-red`

Meaning is each label's GitHub description, verbatim.

- `bug` goes on the issue; on the PR when there is no issue.
- A hand-added `security` label reaches CI only on the next run: push, or close and reopen the PR ([dep-management.md](docs/ops/dep-management.md#release-age-cooldown)).
