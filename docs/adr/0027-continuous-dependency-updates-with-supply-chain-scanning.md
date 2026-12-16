# ADR-0027: Continuous dependency updates with supply-chain scanning

- **Status:** Accepted; scan placement and the mechanics of the amendments superseded by [ADR-0028](0028-dependency-ci-coverage-matrix-and-gated-deploy.md)
- **Date:** 2026-05-15
- **Confidence:** Medium-High — the design rests on established industry patterns (Renovate + OSV-Scanner + Trivy is the OSS-tier supply-chain baseline at this stage). Renovate is installed and actively raising and merging dependency PRs, but the allowlist schema has only been exercised against the empty baseline and the quarterly-review cadence has not yet completed a full loop. Promote to High once a quarterly review walk completes and the allowlist has been exercised against a real advisory.

## Context

Dependency hygiene has so far been a **manual audit** triggered by guilt rather than schedule. The most recent pass ([#187](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/187), 2026-05-15) accumulated in under two months:

- ~25 patch/minor bumps batched into one omnibus PR
- One ESLint major cluster (`eslint` 9→10, `@eslint/js`, `globals` 14→17, `typescript-eslint`, `lint-staged` 16→17)
- One Node base-image bump (3 CVEs)
- One Docker Engine bump (2 CVEs, including in-container privesc)
- Two **non-drop-in migrations** carved into separate issues:
  - [#191](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/191) — `minio/minio` upstream-archived 2026-04-24, caught ~3 weeks late
  - [#192](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/192) — `libxmljs2` README literally `# NO LONGER MAINTAINED`, caught only by this audit
- Two driver-level switches (`pdf-lib` → `@cantoo/pdf-lib`, `pdf-parse` → `unpdf`)
- A patch deletion (`@aws-sdk+xml-builder` patch rendered obsolete by upstream rewrite)

This pattern is structurally fragile in three ways:

1. **Batching correlates risk.** A regression in one of 25 bumps becomes a bisect through the whole batch. Each bump's CI signal is invisible.
2. **CVE time-to-merge is weeks, not hours.** The Caddy admin-socket and FastCGI advisories, the Docker `containerd` DoS, and the MinIO session-policy privesc all sat unpatched until a human noticed.
3. **Dying upstreams surface late.** MinIO's archive flag flipped on 2026-04-24; the project found out three weeks later during a routine audit. The agent that originally recommended MinIO (during initial stack selection) did **not** check upstream lifecycle — a known LLM failure mode. The fix is a process bar, not a "be more careful" rule.

Constraints:

- **No commercial budget.** Snyk / Mend / Sonatype IQ tiers are out of scope for an LLM-driven solo project.
- **Single-tenant dev/eval environment.** SLSA / SBOM / `cosign` provenance are appropriate when shipping to enterprise customers or distributing artifacts publicly; the trigger for adopting them is going multi-tenant or third-party-distributing, neither of which is the current state.
- **Test confidence is high for unit + integration, absent for E2E.** `ci.yml`'s `lint` + `check` gate unit + integration on every PR. Playwright is `workflow_dispatch`-only ([`e2e.yml`](../../.github/workflows/e2e.yml)), so **no PR carries an E2E signal**. Auto-merge on green CI is a credible default for patch/minor; majors need the E2E run performed by hand ([dep-management.md § Weekly wrangler](../ops/dep-management.md#weekly-wrangler) step 4).
- **Dependabot Alerts is already on** at the repo Security tab.

Forces:

- The standard commercial baseline for a single-tenant Node project is **Renovate or Dependabot for updates + a vuln scanner in CI + ADR-discipline at dep adoption time**. We currently have one of three (Alerts).
- The MinIO failure mode is not a tooling gap alone — it is a **decision-time discipline gap**: no record of "what was the upstream health of MinIO on the day we adopted it." Adding that record creates a re-evaluation trigger that does not depend on someone remembering.

## Decision

We will adopt **three coupled changes**:

### 1. Renovate as the primary update bot

`.github/renovate.json` with:

- **Schedule:** none for routine non-majors since [§2026-10-29](#2026-10-29--security-releases-outside-npm): raised as released. Majors wait for approval on the Dependency Dashboard. Vulnerability PRs bypass the PR concurrency limit.
- **Grouping:** seven lockstep clusters, one PR per cluster — AWS SDK (`@aws-sdk/**`), ESLint cluster (`eslint` + `@eslint/js` + `globals` + `typescript-eslint` + `eslint-plugin-react-hooks` + `eslint-plugin-react-refresh`), Vitest pair (`vitest` + `@vitest/coverage-v8`), React quartet (`react` + `react-dom` + `@types/react` + `@types/react-dom`), Fastify family (`fastify` + `@fastify/**`), Drizzle pair (`drizzle-orm` + `drizzle-kit`), and Caddy (the two `caddy` base-image FROM tags and the `xcaddy build` version all track the `caddy` Docker image, grouped into one PR so all three advance to the same version together; sharing one datasource keeps them in lockstep. The `caddy-dns/cloudflare` plugin tracks separately as a Go module).
- **Per-major-version PRs.** No grouping across majors; each major bump gets its own PR with the changelog inline.
- **Auto-merge** for patch + minor (plus digest/pin/lockfile) when CI is green, including the lockstep clusters — grouping consolidates one PR per cluster, it does not gate the merge. Majors never auto-merge, nor do Docker host packages: they merge after acceptance on the VPS, quarterly ([ADR-0009](0009-pin-docker-versions-across-environments.md)).
- **Release-age cooldown, 3 days.** Inherited from `config:best-practices` → `security:minimumReleaseAgeNpm` on the Renovate side; set again in `.npmrc` (`min-release-age=3`) for the resolution paths Renovate hands to npm, and backstopped by a required CI check on the candidate lockfile ([2026-09-17 amendment](#2026-09-17--a-release-age-gate-on-the-lockfile-complementing-the-resolver-cutoff)). Outside npm, only datasources with verified release timestamps (Actions, CLI binaries, Go modules); not Docker images — [§2026-10-29](#2026-10-29--security-releases-outside-npm) — except the storage emulator's ([ADR-0022 § Amendments](0022-binary-storage-b2-compliance-object-lock.md#amendments)).
- **Lockfile maintenance** PR daily to bound transitive drift (see the [2026-08-06 amendment](#2026-08-06--renovate-does-not-remediate-transitive-deps)).
- **Managers:** `npm`, `dockerfile`, `docker-compose`, `github-actions`, and five `customManagers` of type `regex`, each covering a pin the built-in managers cannot see:

  | #   | Surface                                                                                                                        | Datasource                   |
  | --- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
  | 1   | Caddy version (`xcaddy build vN.N.N`, `docker/caddy/Dockerfile`)                                                               | `docker`                     |
  | 2   | Go modules in `xcaddy … --with <module>@vX` (`caddy-dns/cloudflare` plugin, `golang.org/x/net`, `go-jose/v4`), same Dockerfile | `go`                         |
  | 3   | PostgreSQL major in `Dockerfile.backup` apk pins                                                                               | `docker`                     |
  | 4   | CLI binaries installed by URL + SHA256 in a workflow or composite-action step (OSV-Scanner, actionlint, ripgrep, age)          | `github-release-attachments` |
  | 5   | Docker host apt packages, `docker/host-versions.txt` ([ADR-0009](0009-pin-docker-versions-across-environments.md))             | `deb`                        |

  Manager 4 closes a gap this ADR had left open: a binary pinned by checksum with no update path is the same "adopted-already-dying" failure this ADR was written to retire, and it is worse on a **scanner** — a stale OSV-Scanner keeps reporting green while no longer knowing about new advisories. The `github-release-attachments` datasource locates the release's checksums asset from the current digest and re-reads it on the next release, so version and SHA256 advance in one PR; no checksum is ever hand-edited. When no checksums asset matches — `age` ships only Sigsum `.proof` files — it falls back to hashing the release assets directly and matching on the digest, so a checksum-less upstream is still tracked. It is driven by an inline `# renovate:` annotation at the call site, and requires `currentValue` to be the literal git tag, `v` prefix and all or neither (`v`-prefixed for OSV-Scanner, unprefixed for ripgrep), because the digest lookup calls `GET /releases/tags/{currentValue}` verbatim.

  `github-releases` is the wrong datasource for this manager even though the shape looks identical: its digest is the release tag's **commit** SHA, not an asset checksum, so it would overwrite a 64-hex `expected_sha` with a 40-hex value — failing the workflow's checksum compare and then falling out of the manager's `[a-f0-9]{64}` match entirely, leaving the pin untracked.

  **Out of scope for Renovate:** Alpine `apk add` packages on top of base images (unpinned versions; surface enumerated and walked in [`docs/ops/dep-management.md` § Quarterly lifecycle review](../ops/dep-management.md#quarterly-lifecycle-review)). It is a deliberate exclusion with a documented manual review; **no pin is left both unautomated and unreviewed.**

Dependabot Alerts stays on at the GH Security tab as the CVE **notification** surface. Renovate is the **action** surface for **direct** deps only — its vulnerability PRs, whether sourced from GitHub alerts or from `osvVulnerabilityAlerts: true`, are [direct-dependency-only by design](https://docs.renovatebot.com/configuration-options/#osvvulnerabilityalerts) ("You will only get OSV-based vulnerability alerts for _direct_ dependencies"). Transitive npm deps were owned by two other mechanisms; since [ADR-0028 § 2026-11-25](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#2026-11-25--dependabot-security-updates-off-they-bypass-the-cooldown), by `lockFileMaintenance` alone:

- **Dependabot security updates** (the PR-raising half, distinct from Alerts) — for npm it raises a fix PR even when the vulnerable package exists only in the lockfile, [updating the parent dependency when that is the only route](https://docs.github.com/en/code-security/dependabot/dependabot-security-updates/about-dependabot-security-updates).
- **Daily `lockFileMaintenance`** — bounds transitive drift to ~24h for advisories Renovate files no PR for.

### 2. Supply-chain scanning in CI (blocking)

> Tool choices stand; where each scan runs and what it blocks: [ADR-0028 § Decision](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#decision).

- **OSV-Scanner** (CLI pinned by SHA256) — scans the npm tree against the OSV database. Free, OSS, broader DB than `npm audit`, but **not a superset of it** — both key on `(ecosystem, name, version)` and each carries records the other lacks (see the [2026-08-28 amendment](#2026-08-28--repo-level-advisories-and-what-no-layer-covers)). **Blocks merge on any vuln the change introduces** ([2026-10-31 amendment](#2026-10-31--pr-gates-judge-the-change-not-main)); the nightly run fails on any vuln on `main`. The CLI has no severity flag, so the implementation gates on every advisory OSV.dev publishes. This is stricter than originally drafted (HIGH/CRITICAL) and matches the project's "refuse-or-block, never downgrade" principle. False positives go through `osv-scanner.toml` with the owner/reason/expiry schema in §Negative.
- **Repo-level GitHub advisories** (`scripts/check-repo-advisories.mjs`) — reads each direct dep's `/security-advisories` endpoint, where advisories that were never promoted to the global database do exist. Covers what neither lockfile scanner structurally can. **Blocks merge on a match the change introduces** ([2026-10-31 amendment](#2026-10-31--pr-gates-judge-the-change-not-main)); fails closed on API errors. Added by the [2026-08-28 amendment](#2026-08-28--repo-level-advisories-and-what-no-layer-covers), which also states what all three layers leave uncovered.
- **Trivy** (`aquasecurity/trivy-action`) — scans the built Docker image, including OS packages (`apk`, `apt`) that OSV-Scanner can't see; plus filesystem secret scan and IaC misconfig scan. **Blocks merge on `HIGH` / `CRITICAL`** (Trivy supports `--severity` and the noisier surfaces it scans benefit from the filter); the image scans **also on `UNKNOWN`**: unrated is not yet assessed, not low, and is triaged like HIGH (#724). The image scans block only on findings the change introduces ([2026-10-31 amendment](#2026-10-31--pr-gates-judge-the-change-not-main)); the nightly inventory scan owns the rest. Runs on every PR in the `docker` job, before anything is published.
- **Nightly inventory scan** (`inventory-scan.yml`; nightly, non-blocking) — Trivy **and Grype** over every image the deployment runs, derived from the deploy's compose file. Grype matches binaries Trivy cannot see (`node`, `postgres`); Trivy sees what Grype misses. **Red on `HIGH` / `CRITICAL` or unrated from either.** Grype's verdict is `scripts/ci/grype-gate.sh` over its JSON report. Added by the [2026-10-29 amendment](#2026-10-29--security-releases-outside-npm).

Exceptions to blocking go in a documented allowlist with a review trigger (the pattern from the superseded [ADR-0007](0007-suppress-esbuild-dev-server-advisory.md) is the right shape).

### 3. Lifecycle-health entry on dep-introducing ADRs + quarterly review

- The `vv-adr` skill now requires a `## Dep lifecycle health (as of YYYY-MM-DD)` section on any ADR that commits to a specific named external dep (npm package, container image, SaaS service, source-built binary). Pattern/policy ADRs omit it — for this codebase the excluded set is **0001, 0007 (superseded), 0010, 0013, 0014, 0015, 0017, 0018, 0019, 0021, 0023, 0025**. New ADRs apply the same test: if no named external dep is committed, omit the section. If the ADR delegates lib choice to a design doc (e.g., `ARCHITECTURE.md`), the table lives in the design doc — one source of truth per dep.
- ADRs 0002–0026 are retrofitted in the same change as this ADR (excluding the superseded 0007 and the pattern-only ones listed above). The retrofit landed across two batches — **2026-05-15** for the bulk and **2026-05-18** for ADRs touched during PR review (notably 0005, 0006, and a re-stamp of 0020 when [#199](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/199) introduced `croner`). The `(as of YYYY-MM-DD)` timestamp on each ADR reflects the day that ADR's table was last verified; per the as-of policy, individual table dates need not match. ADR-0008's prose maintenance notes are reshaped into a structured table during the retrofit. ADR-0009 carries both a "Pinned versions" table (version surface) and a separate lifecycle-health section added during retrofit — the two are distinct.
- A **quarterly strategic-dep review** walks the headline deps (framework, ORM, storage SaaS, base images, build tooling) and asks: alive? funded? still our best option? exit ramp documented? Outcomes feed superseding ADRs when warranted. Tracked in [docs/ops/dep-management.md](../ops/dep-management.md).

## Alternatives Considered

### Dependabot-only as the primary update bot

GitHub-native, already half-configured (Alerts on). Ruled out: weaker grouping (no expression-based clusters across ecosystems), no Docker-tag regex manager for arbitrary files (Caddy plugin SHA, apk pins, `download.docker.com` package list), no `lockFileMaintenance` equivalent, no schedule windows. Renovate covers the project's mixed-ecosystem pinning surface; Dependabot would leave half of [#187](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/187)'s scope outside automation. Dependabot Alerts remains on for the CVE notification surface — the two cooperate.

### Manual audits tightened to monthly cadence

The status quo with more discipline. Ruled out: the failure mode is structural, not effort-based. Even monthly audits produce a batched omnibus PR that hides individual signal; CVE time-to-merge stays in weeks. The MinIO archival timing is the proof — a once-a-month audit would still have caught it three weeks late.

### Commercial SCA (Snyk Open Source / Mend / Sonatype IQ)

Best dashboards, license compliance, supply-chain anomaly detection. Ruled out for the current stage: paid tier is not justifiable against an OSS-tier alternative (Renovate + OSV-Scanner + Trivy) that covers the same primary use cases. Revisit if the project distributes artifacts to enterprise customers — that is the trigger that justifies the cost.

### SBOM + provenance now (`syft` + `cosign`)

Generate CycloneDX SBOMs on each release, sign images with `cosign`, target SLSA Level 2+. Ruled out for now: appropriate when an external party consumes the artifact (enterprise customer, regulated industry, distro/registry publishing). The current artifact has one consumer — the VPS — and is built in CI. Recorded as a future-work seam for the multi-tenant / public-distribution transition.

### `npm audit` in CI only

The lightest possible option. Ruled out: covers only the npm tree, no OS-package or container coverage, advisory database lags GHSA, noise floor is high (transitive devDeps trigger constantly). The superseded ADR-0007 is direct evidence of the npm-audit-only path failing in practice.

## Consequences

### Positive

- **Continuous, individually-tested bumps.** Each Renovate PR gets its own CI signal. Regressions surface against the single bump that caused them.
- **CVE time-to-merge measured in hours — for direct deps.** Vulnerability PRs bypass schedule; with auto-merge on green CI for patch/minor, the median CVE patch lands the same day it is published. Transitive-only advisories run on a different path (daily `lockFileMaintenance`, backstopped by the nightly OSV scan; Dependabot security updates until [ADR-0028 § 2026-11-25](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#2026-11-25--dependabot-security-updates-off-they-bypass-the-cooldown)) — see the [2026-08-06 amendment](#2026-08-06--renovate-does-not-remediate-transitive-deps).
- **Dying-upstream signal at decision time.** The mandatory lifecycle-health section converts "the agent recommended MinIO" into "the agent recommended MinIO; here is its archive flag, last release, license, deps.dev score at adoption time." A future reader has an evaluable trail.
- **Quarterly review catches BSL/SSPL relicensings and bus-factor erosion** without depending on someone happening to notice during routine work.
- **Existing artifacts cooperate.** Dependabot Alerts is unchanged.
- **Aligned with the project's "refuse to serve" principle** — CVE scanning in CI blocks the merge, not deferring it to a runtime probe.

### Negative

- **PR queue volume.** Non-majors arrive as released and auto-merge; the weekly wrangler reviews majors and spot-checks the rest, ~30 min/week. More CI minutes than a weekly window: every PR pays ~5 min of merge-queue CI ([§2026-10-31](#2026-10-31--merge-queue-replaces-strict-up-to-date)).
- **Auto-merge runs with no E2E signal.** Playwright is not in the PR gate, so an auto-merged patch/minor lands on unit + integration evidence alone; a browser-level regression reaches `main` and surfaces only at the next nightly E2E run. Mitigations today: auto-merge stays off for majors (the highest-risk class), and § Weekly wrangler step 4 makes the manual E2E run mandatory for them — both leave the patch/minor stream uncovered. **Open gap, not a settled trade:** the real fix is Playwright in the PR gate, blocked on the runtime + flake-surface argument recorded in `e2e.yml`'s header; [#566](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/566) keeps E2E off the PR gate and decides against a flake quarantine.
- **Renovate config drift.** A `.github/renovate.json` that goes stale (new dep types, ecosystem changes) silently degrades coverage. Mitigated by the quarterly review explicitly checking the config.
- **Scanner false positives** for advisories on dead code paths (cf. the original ADR-0007 case). Mitigated by a structured allowlist — never a blanket `--omit=dev`. Every entry in `osv-scanner.toml`, `.trivyignore.yaml` and `.grype.yaml` carries:
  - **id** — the advisory or rule id; a Grype rule without one ignores everything its package selector matches.
  - **owner** — a valid GitHub handle.
  - **reason** — why the advisory does not apply here.
  - **expiry** — at most **90 days** out; forces a re-review.
  - **scope** (YAML files) — the package or path it is about; mandatory, non-empty and literal (no globs or regexes), since either scanner ignores an unscoped id everywhere.
  - **nothing else** (YAML files) — Trivy and Grype silently accept unknown keys, so a misspelt scope key widens an entry to global.

  `scripts/check-allowlist-schema.sh` enforces this in `lint` and nightly; it is the only expiry check Grype gets. In `lint` an expired entry unchanged from the base only warns ([2026-10-31](#2026-10-31--pr-gates-judge-the-change-not-main)). Where it runs, per-format key names and examples: [docs/ops/dep-management.md § Allowlist](../ops/dep-management.md#allowlist).

### Operational

Implementation ships in this ADR's PR:

- `.github/renovate.json` — schedule, grouping, auto-merge rules, manager set.
- `.github/workflows/ci.yml` — OSV-Scanner step (blocks on any vuln the change introduces, [2026-10-31 amendment](#2026-10-31--pr-gates-judge-the-change-not-main); CLI has no severity flag) + Trivy steps placed by gating role:
  - **`lint` job** (every event, required): Trivy filesystem-secret scan (no `severity:` filter — many of Trivy's built-in secret rules, e.g. `jwt-token`, `age-secret-key`, `slack-web-hook`, ship at MEDIUM and would be silently dropped by HIGH/CRITICAL; within scanned files any rule match blocks the PR) and Trivy IaC-misconfig scan (HIGH/CRITICAL — IaC has the noisiest baseline of the three Trivy scans, the filter keeps the signal-to-noise workable). Trivy's built-in skip list (`node_modules`, `.git`, lockfiles, binary extensions, paths matching test/example/vendor/`.md`) applies; it is a known residual coverage gap.
  - **`docker` job** (every event but `push`, required): Trivy app- and backup-image scans (HIGH/CRITICAL/UNKNOWN) on the exact bytes it pushed by digest, blocking on findings the change introduces ([2026-10-31 amendment](#2026-10-31--pr-gates-judge-the-change-not-main)). Build, push and naming: [ADR-0011 § Decision](0011-build-images-in-ci-distribute-via-ghcr.md#decision).
- `.github/workflows/security-scheduled.yml` — nightly OSV-Scanner run against `main` so newly-published advisories surface without waiting for a PR.
- `osv-scanner.toml` (repo root) — allowlist file; empty on landing, schema documented in `docs/ops/dep-management.md`.
- `.trivyignore` (repo root) — allowlist file for Trivy; empty on landing, same schema discipline. Replaced by `.trivyignore.yaml` (§2026-10-29).
- [docs/ops/dep-management.md](../ops/dep-management.md) — runbook (first-run setup, weekly wrangler, quarterly review, allowlist schema).
- `scripts/check-allowlist-schema.sh` + `scripts/__tests__/check-allowlist-schema.test.sh` — wired into the `lint` job; rejects allowlist entries violating §Negative.

**Gating model rationale.** Trivy fs-secret + IaC scans live in `lint` rather than `docker` because they need no built image and `lint` is the cheaper job to reach. Image-vuln scanning lives in `docker`, which needs the built image. `lint`, `check` and `docker` are the required content gates, all three on every PR; `publish` and `Spec-change declaration` are required too, as ordering and declaration checks ([dep-management.md § First-run setup](../ops/dep-management.md#first-run-setup), step 5).

The `docker` job was originally path-filtered, and the filter was load-bearing in the wrong direction: a skipped required check [counts as successful on GitHub](https://docs.github.com/en/actions/using-jobs/using-conditions-to-control-job-execution), so any PR outside the filter merged with its image neither built nor scanned — and `src/**`, which changes image bytes on nearly every PR, was excluded on purpose. The filter is gone (#355); the acknowledged tradeoff below went with it.

**Backup image at PR time (#219).** `Dockerfile.backup`'s `FROM ghcr.io/.../projekt-manager:${APP_IMAGE_TAG}` references the GHCR copy of the app image, which does not exist while the PR is still open. Without indirection the backup image's CVE surface (its own `apk add` layers on top of `node:22-alpine`, plus everything the app image carries) could only be scanned after publish. That mode put `main` red in #218 — a base-layer CVE landed via a Renovate auto-merge that passed PR-CI, then the post-merge backup scan failed. Closed since #355 by ordering rather than indirection: `build-scan-smoke` pushes the app image by digest first, so the backup build aliases its `FROM` to a reference that genuinely exists — `build-contexts: <app_repo>:<sha_tag>=docker-image://<app_repo>@<digest>` — and both images are scanned before either carries a name. No `Dockerfile.backup` change and no driver downgrade. The earlier form exported the app image as an OCI layout and aliased through `oci-layout://`, which avoided a registry round-trip at the cost of the layout and the pushed image being two different builds; the digest reference is the same technique against a published artifact instead of a local one.

The same aliasing is what lets the whole build → scan → smoke sequence run ahead of any push (#355). What follows it is a digest push, which carries no tag, and then `tag-images` — a separate composite gated on every other check — is what makes the result reachable by name.

Acknowledged tradeoff: every PR now pays the image build (~6–7 min) instead of most PRs skipping it. That is the price of the gate being a gate; the ~5 min post-merge rebuild it replaces makes it roughly neutral per merged PR.

`ignore-unfixed` is NOT set on any image scan: a no-fix-yet CVE is still a finding, and an operationally-tolerable case goes in `.trivyignore.yaml` with owner/reason/expiry ≤90d. This makes the failure mode visible — when an unfixable upstream CVE lands, the nightly inventory scan stays red, and any change that introduces it is blocked, until either the upstream fixes it or an operator writes a deliberate, time-bounded allowlist entry; the `ignore-unfixed: true` shortcut would have suppressed it silently forever. The runbook's [§CVE handling](../ops/dep-management.md#cve-handling) covers the operator procedure.

- The `vv-adr` skill template is updated; retrofits to the existing ADRs in the included set land in the same change as this ADR.
- No env-var or schema impact.

## Amendments

> History and rationale. What each one means now: [ADR-0028 § Decision](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#decision).

### 2026-11-01 — Docker host advisories: the per-component exception

§2026-10-29 rules out per-component checks, because control 1 keeps everything current. The Docker host packages are the exception: ADR-0009 bumps them once a quarter, so control 1 does not reach them, and neither do controls 2 (`docker-host` exempt) or 3 (images only). A nightly feed of their upstream repos' advisories fills the gap: [ADR-0009 § 2026-11-01](0009-pin-docker-versions-across-environments.md#2026-11-01--advisories-reach-the-operator).

### 2026-10-31 — Merge queue replaces strict up-to-date

Raised in [#668](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/668), flaw 2. Under strict, GitHub auto-merge never updates a branch and Renovate auto-merges one PR per base branch per run, so each merge sent every other open PR back to wait for the next run: ≥ 4 h, 17 h observed, 10 PRs stalled. With `prConcurrentLimit` at 10 (§2026-10-29), the runtime-image updates and lockfile maintenance this ADR depends on sat _Rate-Limited_ behind them.

**Decision.**

- `merge_queue` on `main protection`, strict off. The queue tests each PR against `main`'s head, so throughput is CI time. Settings and operation: [dep-management.md § First-run setup](../ops/dep-management.md#first-run-setup), step 6.
- `rebaseWhen: conflicted`: a PR that is only behind needs no rebase.
- `prPriority: 1` for runtime-image updates and `lockFileMaintenance`: they take the next free PR slot first.

Resolves the `prConcurrentLimit` revisit trigger (§2026-10-29). **Accepted:** ~5 min of queue CI per PR, human PRs included. `main` fast-forwards to the commit the queue tested, and since [#683](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/683) `main`'s image is the one that run built ([ADR-0011 § 2026-10-31](0011-build-images-in-ci-distribute-via-ghcr.md#2026-10-31--build-once-in-the-queue-name-on-land)).

### 2026-10-31 — PR gates judge the change, not `main`

Raised in [#668](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/668). Right after control 1 (§2026-10-29) landed, two Medium advisories with no in-range fix were published against what `main` ships (`glob`, `minimatch`; both unreachable). OSV-Scanner in `lint` turned every PR red, the Node and Postgres updates #637 exists for included, and `promote`, which needs `lint`, stopped naming images for `main`. Blocking those merges removed no exposure: the code was already on `main`. It blocked remediation, and made an allowlist entry the price of any merge.

**Corrected premise.** §Decision.2's "blocks merge on any vuln" conflated two questions: does this change make `main` worse (the PR gate), and is `main` vulnerable (the nightly). Corrected in place.

**Decision.**

```
lint  (pull_request, merge_group, push*) head − base findings  ─▶ red blocks the merge
docker, promote fallback (image scans)   head − :main image    ─▶ red blocks the merge / naming
security-scheduled.yml, inventory-scan   main, absolute        ─▶ ci-red issue ─▶ fix, or allowlist (§Negative)
```

`push*`: only when the commit has no `sha-<commit>` set ([ADR-0011 § 2026-11-12](0011-build-images-in-ci-distribute-via-ghcr.md#2026-11-12--the-push-run-re-tests-only-on-fallback)).

- Base (`scripts/ci/gate-base.sh`): the test merge commit's first parent (`pull_request`; HEAD must be that merge), the queue's base (`merge_group`), the previous `main` (`push`), the default branch's tip (`workflow_dispatch`, a branch deployed by hand). Anything else, or a base that cannot be resolved or read, fails the job.
- OSV-Scanner (`scripts/check-osv-introduced.mjs`) keys a finding on (advisory id, ecosystem, package name). Not on version or location: any new instance of a package the base already has under the same advisory (a bump that stays vulnerable, a second copy) introduces nothing; no worse than the per-id allowlist. Not `osv-reporter`: it keys on source path and version. The verdict is read from the results, so their shape and their agreement with the CLI's exit code are checked.
- Repo-level advisories (`check-repo-advisories.mjs --base-lockfile`): the base version is judged on the same ranges as the head's, global when it exists, so the coarser repo-level range cannot pass an introduced finding as pre-existing.
- Trivy image scans (`.github/actions/trivy-image`, verdict `scripts/ci/trivy-gate.sh`; #725, 2026-11-03): base = the `:main` image, scanned after the head in the same job with the same DB and `.trivyignore.yaml`, so a lapsed entry shows on both sides. A finding is keyed on (id, package, location in the image): location, unlike OSV's key, because the allowlist is path-scoped. Secrets in the image are judged the same way. `:main` lags the true base (until `promote`; behind earlier entries of a queue batch): a change that brings back what a newer base fixed passes, and the nightly stays red on it. The `lint` fs secret and IaC scans stay absolute: `.trivyignore.yaml` holds only `vulnerabilities` entries, so no lapse can red them, and no nightly runs them to own `main`'s state.
- Allowlists apply to both sides. An expired entry the change did not touch turns the nightlies red, not every PR: `lint`'s schema check only warns on it (`--base-dir`), and `check-repo-advisories.mjs` honours `effectiveUntil` itself, like OSV-Scanner. An entry a change adds or edits is held to the full contract.
- The inventory nightly checks the allowlist schema in its own job: a lapsed entry turns the run red without stopping the scans.
- Every exception with no expiry of its own has a row in `exception-register.yaml`, gated like the allowlists in `lint` and the nightly security scan ([dep-management.md § Exception register](../ops/dep-management.md#exception-register)).

**Accepted.** A new advisory on `main` shows as a ci-red issue instead of red PRs. Exposure is unchanged, provided a red nightly is cleared (fix or allowlist entry), not left standing. While it is red, each later red run's comment names what it added, or what it could not compare (`notify.yml`).

### 2026-10-29 — Security releases outside npm

Raised in [#637](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/637). `main` and the VPS ran Node 24.16.0 through three Node security releases, and PostgreSQL 17.9 through two minor releases fixing 35 CVEs. Every layer stayed green:

| Layer                         | Why it missed                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Renovate vulnerability PRs    | OSV/GitHub ecosystems only. Runtimes, base images and CLI binaries (`docker`, `node-version`) can never get one.                            |
| Renovate routine queue        | Starved by our config (weekly window, `prConcurrentLimit: 1`) and a pin branch that fails every run. The only update path left for non-npm. |
| Floating `postgres:17-alpine` | `up -d` keeps a tag already present, so `db` ran whatever was first pulled.                                                                 |
| Trivy image scan              | Matches package-manager records only. The tarball-installed `node` and source-built `postgres` binaries are invisible to it.                |
| Scan scope                    | Hand-picked: app + backup, at PR time. `caddy` and `postgres` never scanned; nothing re-scanned after merge.                                |

**Corrected premise.** §2026-08-06 called the routine backlog "a throughput question, not a security one": for everything without vulnerability alerts, throughput _is_ the security path.

**Decision.** The apt model — stay current on maintained stable lines by default, make a broken updater loud, scan what ships as a second line. No per-component checks, no custom scanner machinery (one exception: §2026-11-01).

```
1 current by default  Renovate: non-majors any time, auto-merged, some aged    ─▶ fixes land in days, CVE indexed or not
2 updater health      nightly: Dependency Dashboard errored / stalled / stale  ─▶ red  (catches a broken 1)
3 known vulns         nightly: Trivy ∪ Grype over every deployed image         ─▶ red
4 deploy urgency      `deploy-asap` label on merge                             ─▶ "Deploy pending" issue for the operator
```

Detection cannot be the answer for runtimes on its own: binary matching waits on NVD enrichment (≥ 7 days measured for Node 24.22.1). Control 1 closes that window; 2 and 3 prove it is working. Runs = declared follows from digest pins: `up -d` pulls a digest not present locally and recreates the container.

**Landed: control 3.**

- `inventory-scan.yml`: nightly, one job per image `scripts/ci/deploy-inventory.sh` derives from the deploy's own compose file and profiles (`scripts/lib/deploy-compose.sh`, shared with `deploy.sh`). Same floor as the PR gate. First-party images are scanned at `main`.
- `scripts/check-notify-coverage.sh`: every scheduled workflow is in `notify.yml`'s list, or the PR fails.
- Allowlists: `.trivyignore` → Trivy-native `.trivyignore.yaml`, plus `.grype.yaml`, both under §Negative's contract. Plaintext could only ignore an id everywhere — a gosu Go-stdlib entry would have hidden the same CVE in Caddy.
- `db` pinned to the digest the VPS runs (17.9): declares what runs, not a bump.

Day-one findings:

| Finding                                              | Found by     | Disposition                                                                                                                                                         |
| ---------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node 24.16.0 (app, backup)                           | Grype        | Held red until control 1 brings it current — the proof that the system remediates without a hand bump                                                               |
| PostgreSQL 17.9 (`db`)                               | Grype        | Held red, same reason                                                                                                                                               |
| gosu: 26 Go stdlib CVEs (`db`)                       | Trivy        | Unreachable on its privilege-drop path; allowlisted, path-scoped                                                                                                    |
| Caddy: brotli-libs, curl                             | Trivy, Grype | Runtime moved to `scratch` (binary, CA bundle, state dirs): no OS packages to patch or to go stale on a host. The upstream rebuild of 2026-10-28 still carries both |
| Caddy: `golang.org/x/net` v0.59.0                    | Trivy, Grype | Raised above Caddy's own requirement, Renovate-tracked                                                                                                              |
| Caddy: go-jose v4.1.5 / v3.0.5 (GHSA-mgcc-cww5-fp2q) | Trivy, Grype | v4 raised to 4.1.6, Renovate-tracked; v3 has no fix — JWK-parsing DoS on ACME-server/PKI paths our Caddyfile does not enable, allowlisted scoped to the v3 module   |

**Outcome:** both held findings cleared without a hand bump — Renovate's [#677](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/677) (Node 24.22.2) and [#680](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/680) (PostgreSQL 17.11), merged 2026-10-31; the next nightly inventory scan (2026-11-01) is green.

Caddy is built on the host; measured, its binary is byte-identical across a cached and a no-cache build, so the nightly scans what a host builds from the same inputs.

**Landed: controls 2 and 4.**

- `renovate-health.yml` (`scripts/ci/renovate-health.mjs`): nightly, red on an unknown or problem dashboard section, an Awaiting Schedule branch other than `docker-host` / `lock-file-maintenance`, a dependency lookup failure, or a Renovate PR open > 7 days (`docker-host` excepted); a missing or duplicate dashboard is red. The section list is an allowlist, so a format change is red.
- Liveness is a probe, not `updated_at`: Renovate edits the dashboard only when its body changes (29 h without an edit measured with Renovate healthy). Each run ticks the Mend app's _manual job_ box; Renovate's next job unticks it. Still ticked the next night → red.
- `deploy-asap`: Renovate adds it to vulnerability PRs and to patch, minor and digest updates of `node`, `postgres` and `caddy` in the files that build or run production; Dependabot to its security updates until [ADR-0028 § 2026-11-25](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#2026-11-25--dependabot-security-updates-off-they-bypass-the-cooldown); humans to hand-written security fixes. `deploy-pending.yml` runs on every push to `main`; a `deploy-asap` merge opens, or comments on, one _Deploy pending_ issue assigned to the operator. It runs on `main` so `notify.yml` catches its failures; a merge it cannot resolve to a PR is red, and that red issue is closed by hand, not by the next green run.
- `scripts/check-notify-coverage.sh` now also covers push-to-main workflows.

**Landed: control 1.**

- Non-majors at any time, auto-merged on green CI. `prConcurrentLimit` back to Renovate's default (10) and `prHourlyLimit: 0`: control 2 reads Rate-Limited as red, and an hourly cap would show every burst as Rate-Limited. Only `docker-host` keeps a limit exemption, for its one-week quarterly window. Majors wait for Dependency Dashboard approval (Pending Approval, benign to control 2).
- `pinDigests: false` for Docker deps a regex manager extracts. Where the regex captures no digest (apk names, `xcaddy`), the pin failed and took the grouped pin branch down with it every run.
- Non-npm cooldown, 3 days, only where a release timestamp was verified (local dry-run, 2026-10-30): `github-tags` (Actions), `github-release-attachments` (CLI binaries), `go`. **Not `docker`:** Docker Hub refuses anonymous tag paging past 1,000 tags, so `node` (9,270 tags) and `postgres` (1,433) arrive without a timestamp. Under `timestamp-required` they would be held forever as Pending Status Checks, where control 2 cannot see an age. Not `node-version` either: `.nvmrc` shares the `node` branch with the image, and a one-sided cooldown splits them. Residual: a malicious publish of an official image, or of the GHCR validator image, is not delayed. Measured as an anonymous client; whether Mend authenticates to Docker Hub is unknown and not ours to control, so the config does not depend on it. Since 2026-12-16 one Docker exception: the storage emulator images, under 1,000 tags each ([ADR-0022 § Amendments](0022-binary-storage-b2-compliance-object-lock.md#amendments)).
- `renovate-config-validator --strict` in `lint`, from the digest-pinned Renovate image. An invalid config otherwise stops Renovate unseen until control 2 (≤ 48 h). Renovate releases several times a day, so that one image updates weekly; control 2 exempts its branch.
- CI and e2e run against the `db` image (same tag@digest, same Renovate PR), so an auto-merged `db` bump is tested first.
- The `caddy-dns/cloudflare` plugin tracks release tags through the `go` datasource instead of `master` through `git-refs`, which has no timestamp: the plugin runs in the proxy that holds the Cloudflare token, and unthrottled auto-merge would otherwise take any push to `master` within hours.
- `docker-compose.http.yml`'s Caddy is pinned and tracked by a regex manager: Renovate's YAML parser reads `build: !reset null` as the string `"null"`, so its compose manager treats the service as built locally and skips it. **Gone** with ADR-0013's deprecation (#1151).
- Raising `prConcurrentLimit` above 1 is a merge-queue revisit trigger ([dep-management.md § First-run setup](../ops/dep-management.md#first-run-setup) step 6). Strict up-to-date stays until the trade is re-measured on the drained queue (#637). **Superseded** before the queue drained: strict stalled it ([§2026-10-31](#2026-10-31--merge-queue-replaces-strict-up-to-date)).

### 2026-09-17 — A release-age gate on the lockfile, complementing the resolver cutoff

`scripts/check-release-age.mjs` fails any PR whose lockfile introduces a version younger than 3 days. It **complements** `.npmrc`'s `min-release-age`; it does not replace it. The two do different jobs:

```
min-release-age (resolver)  prevents — young versions never enter the lockfile
release-age gate (CI)       reports  — judges what landed, names the package,
                                       can be overruled on the record
```

**Why replacement was rejected.** The resolver cutoff is not only policy, it is what makes a daily regeneration converge on aged versions. Without it `lockFileMaintenance` resolves everything to newest-available, and the gate — which can only block, never delay — goes red on the fresh crop. Measured against `main` on 2026-09-18: a cooldown-free regeneration introduces **70 new versions, 33 of them under 3 days**, the youngest at 0.0d, with a new crop each day and no version stable long enough for an allowlist entry to track. That is the §2026-08-06 starvation through a different door. Upstream says the same — `security:minimumReleaseAgeNpm` nulls `minimumReleaseAge` on `lockFileMaintenance` and attaches a PR note telling you to "confirm whether your package manager perform its own validation".

**What each side still gets wrong.** A resolver cutoff cannot explain itself (`ETARGET` names a package, not a policy), cannot be overridden below npm 11.17.0, and fails by producing nothing — so the stall re-arms on every direct-dep floor raise. The gate does not fix that: an ETARGET yields no lockfile, so there is nothing to judge and nothing to name. What the gate covers is the young version that _does_ land — naming package and version, waivable through `release-age-allowlist.json` under the `osv-scanner.toml` owner/`reason`/`effectiveUntil` rules, validated by the gate itself. The stall stays open until the exclusion below; recovery meanwhile is [dep-management.md § When resolution ETARGETs](../ops/dep-management.md#when-resolution-etargets). `security`-labelled PRs waive age findings wholesale, mirroring Renovate's own vulnerability carve-out — without it the gate would be stricter than the policy it implements.

**Available once npm ≥ 11.17.0 (Node 24.21.0): `min-release-age-exclude`.** Previously rejected here because exempting a direct dep let `lockFileMaintenance` float it to a same-day version and auto-merge. The gate catches precisely that, so the objection no longer holds, and npm's exclusion does not extend to a package's own dependencies — a bounded, per-case ETARGET escape. In use since 2026-11-01: Node 24.22.2 ([#677](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/677)) bundles npm 11.19.1, and `devEngines` ([#700](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/700)) holds workstations to it. It replaces `--min-release-age=0` in the vulnerability-PR recovery ([dep-management.md § When resolution ETARGETs](../ops/dep-management.md#when-resolution-etargets)).

**What no cooldown buys.** Only versions withdrawn from the registry inside the window — the malicious-publish case. Under daily re-resolution the cutoff advances a day per day, so it is a delay line over the version history rather than a filter on it: a broken release is reached 3 days late, never skipped, because at the moment it becomes eligible its fix is younger than the cutoff. Known-broken releases are excluded by version instead — a narrowed range in `package.json`, which is what npm resolves against, plus `allowedVersions` to stop Renovate widening it back.

**Cost.** A script plus CI wiring and registry lookups on every PR that moves the lockfile.

### 2026-08-28 — Repo-level advisories, and what no layer covers

Raised in [#345](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/345) §1. `main` ran a fastify release with a known high-impact advisory and every gate was green.

**Why both scanners missed it.** OSV-Scanner and `npm audit` key on `(ecosystem, name, version)`. `CVE-2026-16732` (trustProxy hop-count `X-Forwarded-*` spoofing, the exact `trustProxy: 1` shape `main` was running) has an OSV record carrying a **GIT range and no `package` field at all** — `POST /v1/query` for `npm/fastify@5.12.0` returns `{}`. `GHSA-3m5p-2c4r-xxw2` 404s on GitHub's _global_ advisory API because it is still a repo-level advisory, so the GitHub Advisory DB does not carry it either. What caught it was `tsc` rejecting a removed type-union member. Luck, not a control.

Not a fluke: the same fastify release fixed a second repo-level-only advisory, `GHSA-w2qp-rph6-63g4`.

**§Decision.2's premise was wrong.** It described OSV as a strict superset of `npm audit` for npm. Neither database is a superset of the other, and neither is a superset of what upstream publishes at its own repo. A GIT-only OSV record is invisible to lockfile scanning by construction. Corrected in-place, along with the same claim in `ci.yml`'s comment.

**Added.** `scripts/check-repo-advisories.mjs`, gating `lint` on every PR and running nightly in `security-scheduled.yml`. For each direct dependency whose upstream is on GitHub it reads `GET /repos/{owner}/{repo}/security-advisories` and fails on a published, non-withdrawn advisory whose vulnerable range the installed version satisfies. Monorepos resolve correctly — the match is on the advisory's own `vulnerabilities[].package.name`, not on the repo. It fails closed: a network error or missing token exits 2, never "clean".

Resolving "whose upstream is on GitHub" is the load-bearing step, and three of npm's four `repository` shapes omit the host because GitHub is npm's default (`eslint/eslint`, `github:ds300/patch-package`). Matching the literal `github.com` alone silently skips them.

Allowlisting reuses `osv-scanner.toml`'s `[[IgnoredVulns]]` ids rather than adding a third allowlist file — same advisory namespace, same owner/reason/`effectiveUntil` contract, already gated by `scripts/check-allowlist-schema.sh`. That script owns the schema; this gate honours `effectiveUntil` itself, like OSV-Scanner ([2026-10-31](#2026-10-31--pr-gates-judge-the-change-not-main): `lint`'s schema check no longer fails on an expired entry unchanged from the base).

**Range precedence.** Repo-level ranges are publisher-written; global ones are curated on promotion. Usually the same split, written differently — and the difference decides the verdict. `GHSA-gpj5-g38j-94v9` on `drizzle-orm` splits the two release lines in **both** records; only the global one bounds them:

| Source     | Ranges for `drizzle-orm`                        |
| ---------- | ----------------------------------------------- |
| repo-level | `<= 0.45.1` · `<= 1.0.0-beta.19`                |
| global     | `< 0.45.2` · `>= 1.0.0-beta.2, < 1.0.0-beta.20` |

`<= 1.0.0-beta.19` is unbounded below, so under plain semver it also covers every `0.x` release — `semver.satisfies('0.45.2', '<=1.0.0-beta.19')` is `true`. The installed `0.45.2` is the patched release on its own line, and the global record's `>= 1.0.0-beta.2` is what says so. When a global record exists its ranges win; when it does not, the repo-level range is all there is and is used. Advisories with a global record are still evaluated rather than skipped, because OSV-Scanner replaced `npm audit` here and the two databases are not supersets of one another either.

The corollary is a false positive with no mitigation: when a split-line advisory is **repo-level-only** — the case this gate exists for — nothing supplies the missing lower bound, and the gate reds on a version that is in fact patched. Left unmitigated on purpose. Inferring a bound the publisher did not write would guess in the false-**negative** direction, and `@fastify/rate-limit`'s unbounded `< 11.2.0` below was a true positive of exactly that shape. The finding output flags the shape and the allowlist is the escape.

**What this layer does NOT cover.** §Decision.2 previously read as complete; it was not, and neither is this. Stated plainly so the next reader does not have to rediscover it:

| Not covered                                         | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Transitive** deps                                 | Only direct deps are walked. A repo-level advisory on a lockfile-only package is invisible.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Packages with no GitHub repository                  | Listed by name on every run; the run output is the current list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Repos with advisories disabled, renamed, or deleted | The endpoint 404s; listed by name on every run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A stale **global** record overriding a repo match   | Global ranges win, so a global record that has not caught up silently clears a repo-level match. The run prints every such disagreement rather than passing in silence; nothing auto-fails it. One whose global review post-dates the publisher's last edit is listed as settled; only the rest ask for a re-check ([#516](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/516)). The review timestamp is the first review only: a publisher edit after it asks for a re-check on every run, even once curators catch up. Residual: a curator narrowing a range wrongly _after_ that edit also reads as settled. |
| A global range **wider** than the publisher's       | The global record is probed only to correct a repo-level match, never to find one — detection against the global DB is OSV-Scanner's job, in the same CI job. A curated range widened before OSV ingests it falls between the two. Keeps the probe at 1 request/run instead of 24.                                                                                                                                                                                                                                                                                                                                             |
| Advisories upstream never files anywhere            | A silently-patched bug is invisible to all three layers. Nothing in CI can close this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Non-npm ecosystems                                  | Docker images, pinned Actions and CLI binaries have no advisory gate. Deployed images are scanned nightly since §2026-10-29, but binary matching lags NVD enrichment; currency (control 1, §2026-10-29) is the intended control.                                                                                                                                                                                                                                                                                                                                                                                               |
| Malicious publishes with no advisory at all         | Different threat, different control — the release-age cooldown below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

**The CI token cannot express "not in the global database" on the single-record endpoint.** Measured — `github.token` in CI run [38276599149](https://github.com/Projekt-Manager-Org/Projekt-Manager/actions/runs/38276599149), anonymous and OAuth locally:

| Endpoint                   | Token             | repo-only `GHSA-4cm8-f57v-mqm6` | global `GHSA-gpj5-g38j-94v9` |
| -------------------------- | ----------------- | ------------------------------- | ---------------------------- |
| `/advisories/{id}`         | `github.token`    | **403**                         | 200                          |
| `/advisories/{id}`         | anonymous / OAuth | 404                             | 200                          |
| `/advisories?ghsa_id={id}` | all three         | 200 `[]`                        | 200, same record             |

A repo-level-only advisory is the gate's own subject matter, and the single-record endpoint answers it with 403 under CI's token. The first CI run died at exit 2 on `GHSA-3m5p-2c4r-xxw2` — one of the two fastify advisories that motivated this amendment.

**Revised 2026-10-12** ([#511](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/511)). The original handling downgraded that 403 to an anonymous request. Anonymous quota is 60/h per runner IP, shared with other tenants, so the gate failed whenever someone else had spent it. The probe now queries `?ghsa_id=` with `github.token`, on the token's own quota: `[]` means not in the global DB, and any answer other than `[]` or that one record exits 2.

**Landed red, deliberately.** The gate found two live repo-level-only advisories on its first real run — `GHSA-grpc-p53c-r64v` (`@fastify/rate-limit`, rate-limit bypass via IPv6 address rotation, fixed only in the 11.x line) and `GHSA-82fw-gwwq-j7x9` (`vitest`, path traversal, fixed in 4.1.11). Both had been open with CI green. Tracked and fixed alongside this change; a gate that ships with its own findings suppressed is not a gate.

### 2026-08-28 — Release-age cooldown, and its limits

Raised in [#345](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/345) §2 as "no release-age cooldown under auto-merge". Half of it was already there; the other half was in a place Renovate structurally cannot reach.

**Already covered.** `config:best-practices` extends `security:minimumReleaseAgeNpm` (`minimumReleaseAge: 3 days` + `internalChecksFilter: strict` for the npm datasource). This repo has extended `config:best-practices` since the ADR landed, so direct npm bumps have never been raised inside the 3-day window.

**The actual gap.** Renovate's `security:minimumReleaseAgeNpm` sets `minimumReleaseAge: null` for `lockFileMaintenance`, `pin`, `bump`, `rollback`, `lockfileUpdate` and `replacement`, because it delegates those to the package manager and has no release timestamp to age against. `lockFileMaintenance` is the daily, PR-limit-exempt, auto-merged path this project relies on for **all** transitive refresh (§2026-08-06 amendment) — so the one update type carrying the most unreviewed surface had no cooldown at all.

**Closed by `.npmrc` `min-release-age=3`.** npm applies the cutoff during resolution — the step Renovate hands off — so it covers the paths the preset carves out, plus local and CI installs. Renovate detects the key and skips its own `--before` rather than conflicting. Measured on the lockfile at `a32d900`: a full regeneration under `min-release-age=3` resolves 63 packages to older versions than an unconstrained run, transitives included. Still in force — §2026-09-17 adds a CI gate on top of it and records why that gate is not a replacement.

**Rejected: adding `minimumReleaseAge` to a local `packageRule` matching `lockFileMaintenance`** (the fix #345 proposed). Local `packageRules` sort after preset rules, so it overrides the carve-out rather than complementing it; with `minimumReleaseAgeBehaviour=timestamp-required` (default since Renovate 42) an absent timestamp counts as not-yet-passed, and `internalChecksFilter: strict` then suppresses branch creation entirely. The likely outcome is lockfile maintenance silently stopping — reopening the exact gap §2026-08-06 was written to close. `.github/renovate.json`'s top-level `description` carries this warning at the config itself.

**Documented non-goal: non-npm cooldown.** _Revised in [§2026-10-29](#2026-10-29--security-releases-outside-npm): Actions, CLI binaries and Go modules carry a verified timestamp and are now aged. Docker images still are not, for a different reason than below: anonymous Docker Hub tag paging stops at 1,000 tags, so `node` and `postgres` carry no timestamp._ `docker`, `github-tags`, `github-release-attachments` and `git-refs` pins carry no release-age delay. Docker Hub and `github-tags` do expose timestamps, so extending is technically possible, but GHCR and Quay do not — and under `timestamp-required` an un-ageable digest is held _indefinitely_ rather than raised, which turns a hardening step into a stalled update path. Revisit if a pin's threat profile changes; do not extend blindly.

**Accepted cost: the security-update bypass only exists on the Renovate half.** Renovate skips `minimumReleaseAge` for vulnerability PRs by design. npm has no equivalent — `min-release-age` flattens to `before = now - 3 days` with no exclusion list below npm 11.17.0, and is `exclusive` with `--before`. So a fix published inside the window still resolves against the cutoff:

```
npm error code ETARGET
npm error notarget No matching version found for <pkg>@<range> with a date before <date>.
```

Renovate's own recovery is dead here. It retries lockfile generation without `--before` on ETARGET, but the retry is guarded on the flag being set (`if (beforeFlag && …)`) — and it deliberately leaves the flag empty when it sees `min-release-age` in `.npmrc`. The PR just stays broken until a human runs `npm install --min-release-age=0` (`--before` is refused as exclusive; since 2026-11-01 the narrower `--min-release-age-exclude`, §2026-09-17) or waits out the window — but only the second option is safe on a `lockFileMaintenance` branch, see the 2026-09-16 note below.

Accepted because the alternative is worse: dropping `.npmrc` reopens the `lockFileMaintenance` gap, which is the daily auto-merged path carrying the most unreviewed surface — re-measured and re-affirmed in §2026-09-17. The failure is loud, but **not** bounded at 3 days as first claimed here: it re-arms on every direct-dep floor raise (§2026-09-17). The bounded per-case escape arrived with `min-release-age-exclude` on npm ≥ 11.17.0 (in use since 2026-11-01, §2026-09-17).

**Fired 2026-09-16** ([#413](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/413)), correcting two claims above.

1. **The manual override is not universal.** It is safe on a vulnerability PR, where a conservative install moves one dep — [#422](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/422) used it to land `fastify@5.12.5` ~1 h after publish. On a `lockFileMaintenance` branch it is not: that path discards the lockfile, so `--min-release-age=0` would re-resolve every transitive at zero cooldown. There the only recovery is to wait — procedure in [dep-management.md § When resolution ETARGETs](../ops/dep-management.md#when-resolution-etargets).
2. **The cutoff can select a known-broken version and hide its fix** — a cost not anticipated here. `@cantoo/pdf-lib@2.11.0` (09-11) ships bare `.json` imports in its ESM build, so Node's loader throws `ERR_IMPORT_ATTRIBUTE_MISSING`; `2.11.1` (09-15) adds `with { type: 'json' }`. Only 2.11.0 was eligible under the 3-day cutoff, so the refresh took the breakage and excluded the repair.

No decision change. (2) is the buggy-release window, which this cooldown explicitly does not buy — it buys the malicious-publish window — and CI caught it before merge. Recorded so the next occurrence reads as a known cost, not a new defect.

### 2026-08-06 — Renovate does not remediate transitive deps

Three incidents cleared transitive npm advisories by hand: [#183](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/183) (`fast-uri`), [#272](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/272) (`undici`, 21 days after the alert opened), [#318](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/318) (`brace-expansion`, `fast-uri`, `undici`). §Consequences.Positive promised hours; the measured latency was days to weeks.

Cause, in two parts:

1. Renovate raises vulnerability PRs for **direct** deps only. None of the affected packages are in `package.json`, and none appear in the Dependency Dashboard's Detected Dependencies list — Renovate never saw them. Its `[security]` PRs on this repo ([#290](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/290), [#294](https://github.com/Projekt-Manager-Org/Projekt-Manager/pull/294)) were both direct deps.
2. The only fallback that would have caught them, `lockFileMaintenance`, was starved. One weekly window behind `prConcurrentLimit: 1` yields ~3 PRs/week against a 29-item queue; no lockfile-maintenance PR had landed since 2026-06-03.

Changed: Dependabot **security updates** enabled at the repo (Alerts alone only notify — they fired correctly on all seven and nothing acted on them); `lockFileMaintenance` moved to a daily schedule with its own unlimited PR budget, the same per-branch exemption `vulnerabilityAlerts` uses. §Decision.1 and §Consequences.Positive corrected in-place. The nightly OSV scan is unchanged and remains the backstop — it detected all three incidents. Security updates are off again since [ADR-0028 § 2026-11-25](0028-dependency-ci-coverage-matrix-and-gated-deploy.md#2026-11-25--dependabot-security-updates-off-they-bypass-the-cooldown): they bypass the cooldown, and daily `lockFileMaintenance` covers what they were enabled for, in range.

Global `prConcurrentLimit` deliberately stays at 1. Raising it is a documented merge-queue revisit trigger (since resolved, [§2026-10-31](#2026-10-31--merge-queue-replaces-strict-up-to-date)), and the routine-update backlog it throttles is a throughput question, not a security one. Tracked as open, not closed. **Wrong** — for everything without vulnerability alerts the routine queue is the only update path ([§2026-10-29](#2026-10-29--security-releases-outside-npm)).

### 2026-07-25 — E2E is not a PR gate

§Constraints and §Negative both assumed Playwright gates every PR. It does not — [`e2e.yml`](../../.github/workflows/e2e.yml) is `workflow_dispatch`-only, so auto-merged patch/minor bumps carry no E2E signal. Both passages corrected in-place; no decision changed.

## Dep lifecycle health (as of 2026-07-27)

Renovate, OSV-Scanner, Trivy, Grype and actionlint are the adopted _tooling_; the choice is reversible (move to Dependabot-only or to commercial SCA later). Concrete tool-version pinning lives in `.github/workflows/*.yml`, `.github/actions/*/`, and `.github/renovate.json`, and every pin is now on a Renovate update path (customManager 4 above closed the last gap); the frozen MinIO mirror left in 2026-12-16 for the Renovate-tracked Silo, [ADR-0022 § Amendments](0022-binary-storage-b2-compliance-object-lock.md#amendments). `scripts/check-renovate-annotations.mjs` scans both roots and fails the build on a pin no manager claims, so the "update path" is enforced rather than asserted.

| Dep                                | Last release         | License    | Maintainership                   | Notes                                                                                                                                                                                                                                                                             |
| ---------------------------------- | -------------------- | ---------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renovate (`renovatebot/renovate`)  | active, weekly       | AGPL-3.0   | Mend, very active                | [deps.dev](https://deps.dev/npm/renovate) — industry default; self-hosted optional                                                                                                                                                                                                |
| OSV-Scanner (`google/osv-scanner`) | v2.4.0, 2026-06-18   | Apache-2.0 | Google OSS Security Team, active | [OSV-Scanner repo](https://github.com/google/osv-scanner) — backed by OSV.dev DB                                                                                                                                                                                                  |
| Trivy (`aquasecurity/trivy`)       | active, frequent     | Apache-2.0 | Aqua Security, very active       | [Trivy repo](https://github.com/aquasecurity/trivy) — de-facto OSS container scanner                                                                                                                                                                                              |
| Grype (`anchore/grype`)            | v0.121.0, 2026-10-19 | Apache-2.0 | Anchore, very active             | [Grype repo](https://github.com/anchore/grype) — added 2026-10-29 for binary matching Trivy lacks; nightly only                                                                                                                                                                   |
| actionlint (`rhysd/actionlint`)    | v1.7.12, 2026-03-30  | MIT        | **single maintainer** (`rhysd`)  | 4.1k stars, repo active (pushed 2026-07-16). Bus factor is the risk, not abandonment: next human contributor is 19 commits to rhysd's 2030. Exit ramp is cheap — it gates workflow files only, so dropping the step costs no runtime behaviour. Re-check at the quarterly review. |

## References

- [ADR-0007 (superseded)](0007-suppress-esbuild-dev-server-advisory.md) — `npm audit`-only baseline that proved insufficient; the suppression pattern is reused for OSV-Scanner allowlists.
- [ADR-0009](0009-pin-docker-versions-across-environments.md) — Docker host version pinning; tracked by manager 5.
- [Issue #187](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/187) — the omnibus audit this ADR is responding to.
- [Issue #191](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/191) — MinIO archival; the canonical failure case for "adopted-already-dying."
- [Issue #192](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/192) — libxmljs2 unmaintained replacement.
- [docs/ops/dep-management.md](../ops/dep-management.md) — runbook complement: cadence, wrangler procedure, lifecycle-review process.
- [Renovate docs](https://docs.renovatebot.com/) — configuration reference.
- [OSV-Scanner](https://google.github.io/osv-scanner/) — scanner + database.
- [Trivy](https://trivy.dev/) — container/image scanner.
- [Grype](https://github.com/anchore/grype) — container/image scanner; binary classifiers for runtimes.
- [deps.dev](https://deps.dev/) — Google's dep metadata aggregator (the canonical "is this package alive" lookup).
