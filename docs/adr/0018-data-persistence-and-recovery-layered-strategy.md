# ADR-0018: Data persistence and recovery — layered strategy

- **Status:** Accepted
- **Date:** 2026-04-15 (Layer 3 status update 2026-04-29; Layer 1 content set expanded 2026-05-22; takeout export/import moved to a server-side job 2026-05-24; Layer 2 verification amended 2026-07-21; import dry-run removed 2026-10-23; export made to be read 2026-12-28; import removed 2026-12-29)
- **Confidence:** High

> **2026-12-29 update — the import is removed** (issue [#1540](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/1540)). No recovery needs it ([DATA.md § Ways back](../../DATA.md#ways-back)): a lost database or a new server is Layer 2's case, a lost file is taken from the export by hand, and after a schema change the import refused the older archive. It cost a permission to replace all data, an upload path for foreign archives, and password hashes in a plaintext archive; the export now leaves them out. `ImportService` stays, reduced to loading an envelope into an empty database: the seed uses it, the roundtrip test proves with it that `data.json` is complete, and a one-off recovery script would start from it. **Decision** and **Consequences** below are changed in place.

> **2026-12-28 update — the export is made to be read.** The system is presumed unreliable, so the export is the owner's way out with their data (issue [#1540](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/1540)). Two consequences for the archive ([data-model.md §5.8](../spec/data-model.md#58-export-archive)): it opens as a page with folders per project, `data.json` beside it for the import; and an attachment that cannot be read no longer fails the export. The archive then names it as missing, and the import accepts exactly the gaps the archive names. A withheld export would cost the owner everything over one file.

> **2026-10-23 update — import dry-run removed.** No caller used it — the import job always commits, and the import dialog has no dry-run. The **Dry-run mode** bullet in **Decision** is removed in place (issue [#555](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/555)).

> **2026-07-21 update — Layer 2 verification is checksum-based.** The Verification cell for **Full DB state** below originally read "asserts schema + row counts". [ADR-0020](0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md) (2026-04-17), the Layer 2 implementation, compares a per-table manifest of **row count + deterministic content checksum** (`md5(string_agg(md5(row(t.*)::text), '' ORDER BY <pk>))`, `src/server/services/backup.ts::computeManifest`) — row counts alone would pass a dump whose contents silently changed. The cell is corrected in place; ADR-0020 §Decision is canonical.

> **2026-05-22 update — Layer 1 content set expanded.** The envelope now carries all user-meaningful business state (issue [#230](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/230)): `users`, `company_profile`, `invoices`, and `invoice_sequence` join the existing `customers` / `projects` / `project_workers` / `attachments`. `customers.ustId` (pre-existing schema drift) now round-trips. `SCHEMA_VERSION` bumped from `2` to `3`; pre-#230 envelopes are rejected outright via `SCHEMA_VERSION_MISMATCH`. The **layer-separation invariant is unchanged** — Layer 1 is still not DR; Layer 2 ([ADR-0020](0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)) remains the cadence-driven durability layer. The "Users excluded" bullet in **Decision** below is superseded by the expanded content set described in [data-model.md §5.8](../spec/data-model.md#58-export-archive).

> **2026-04-29 update — Layer 3 is operational.** Binary attachments ship on Backblaze B2 per [ADR-0022](0022-binary-storage-b2-compliance-object-lock.md) (versioning + Compliance Object Lock + capability split). The "aspirational … gated on that work" framing in **Context** and **Consequences §Negative** below is preserved as-of-decision for context but no longer reflects reality. Client-side encryption of B2 binaries shipped via [ADR-0024](0024-client-side-encryption-of-binary-attachments.md).

## Context

The kickoff commits to automated database backup ([§Done when](../project/kickoff.md#done-when-final-product)) but declares "a backup concept and system beyond that" out of scope ([§Not Doing](../project/kickoff.md#not-doing)). Iteration 7 forces the open question: what "backup" actually means here, and how it relates to the test-seeding path that currently bypasses the API.

Three classes of data with different properties:

1. **Business data** — customers, projects, assignments, archive state. Structured, small, strict-schema, portable as text.
2. **Full DB state** — everything SQL persists, including users and sessions. Byte-exact. The DR anchor.
3. **Binary attachments** — photos, Aufmaß, uploads. Large, opaque. Durability is a storage-layer property.

Further constraints:

- **"Data loss is inevitable"** — an unrestored backup is not a backup. Restore must be continuously verified.
- **No backwards-compatibility work** — shims, format migrations, deprecated wrappers are tech debt.
- **VPN-first threat model** (ADR-0008) — accidents and misconfiguration dominate; targeted attack is out of scope.
- **B2 as binary store** ([ADR-0022](0022-binary-storage-b2-compliance-object-lock.md), #45) — not yet integrated; this decision must not assume it.
- **Existing per-entity bulk endpoints** — partial, ad-hoc, overlapping with the goals here.

## Decision

Treat persistence and recovery as **three independent layers**, each with its own scope, tooling, and restore verification:

| Layer                         | Captures                                                                                                                                     | Trigger                                 | Restore                                                        | Verification                                                                                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Business data (app-level)** | Users, company profile, customers, projects, assignments, invoices, invoice-sequence counters, attachment metadata (archive state preserved) | Human via UI (`data:export` permission) | None in the application ([Ways back](../../DATA.md#ways-back)) | CI roundtrip: export → load into an empty database → export → compare                                                                                                                        |
| **Full DB state**             | Everything in PostgreSQL                                                                                                                     | Scheduled `pg_dump` on the VPS          | `pg_restore`                                                   | Scheduled job restores into ephemeral DB, compares per-table manifest — row count + content checksum ([ADR-0020](0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#decision)) |
| **Binary attachments**        | Uploaded files                                                                                                                               | Continuous, storage-provider-owned      | Provider restore mechanics                                     | Provider durability SLA + documented deployment requirements                                                                                                                                 |

Business-data layer specifics:

- **Full-account export.** Business data and attachment bytes, built by a server-side job (`POST /api/export-jobs`, status, archive download). `ExportService` reads the business data; the job handles the attachments ([ADR-0024 § Full-account export](0024-client-side-encryption-of-binary-attachments.md)). Per-entity surfaces do not exist.
- **Loading an envelope** (`ImportService`, internal, no route): into an empty database only, IDs preserved, all-or-nothing in one transaction.
- **Strict schema versioning**: the export writes a monotonic `schema_version`; `ImportService` rejects any mismatch. **No data-format migration code.** Reading an older archive, if ever needed, gets a one-off script at that moment.
- **Content set — all user-meaningful business state.** The envelope carries `users` (without their password hashes), `company_profile` (singleton), `customers`, `projects`, `project_workers`, `project_messages`, `invoices`, `invoice_sequence`, and `attachments` (metadata only). Ephemeral / derived / device-tied / instance-bound tables stay out: `sessions`, `push_subscriptions`, `project_storage_usage`, `meta_backup_status`, `notification_rule`, `project_unread`, `audit_log`. The first user of a fresh install comes from the admin bootstrap ([ADR-0010](0010-first-run-admin-bootstrap.md)).
- **Attachments.** The envelope describes them (`id`, `projectId`, `kind`, `label`, `fileName`, `mimeType`, `sizeBytes`, `createdAt`, `createdBy`); wrapped DEKs, storage keys and ciphertext sizes stay out. Their plaintext lies beside it as files in the archive. The job decrypts them on the server, and the archive stages only on the VPS, inside the trust radius. This deliberately routes the rare bulk operation's bytes through the VPS — the opposite of the interactive hot path — because reliability beats keeping a once-a-year dump off the box.

The three layers are **complementary, not substitutes.** App-level export is not DR (omits sessions, schema state, indices, derived/instance-bound rows; round-trip is via the application's validators, not a byte-exact snapshot). `pg_dump` is not portability (encodes postgres internals). Binary durability belongs to storage.

## Alternatives Considered

### A single unified backup system

One tool, one artifact, everything. Ruled out: conflates three incompatible data shapes and matches exactly what the kickoff declares out of scope. Also reinvents solutions for problems already handled by existing tools (`pg_dump`, object-storage versioning).

### `pg_dump` as the only strategy

One byte-exact path. Ruled out: no portability between installations, no human-readable test fixtures, leaves the "test data must exercise the API" concern (#90) unaddressed.

### App-level export as the only strategy

Portable and human-readable. Ruled out: cannot capture schema, indices, sequence state, or anything outside domain entities. Portability, not DR.

### Per-entity endpoints kept alongside unified

Keep `/api/export/projects`, `/api/export/customers`, etc. and layer the unified endpoint on top. Ruled out: foreign-system adapters are out of scope, and two shapes (enriched DTO vs. row-fidelity unified) multiply surface area without a concrete beneficiary. Consistent with the no-bw-compat rule.

### App-level data-format migrations

Versioned export with translation code bridging old formats. Ruled out: speculative complexity for a pre-production project with no historical exports that matter. Strict-version rejection preserves the option of a one-off script if production ever demands it.

## Consequences

### Positive

- Each layer uses the right tool for its data shape — no invented machinery.
- The export is continuously verified to be complete via a CI roundtrip; the seed loads its data the same way.
- Strict schema versioning plus no migration code keeps maintenance surface near zero.
- The owner can leave with their data at any time, without the application.

### Negative

- Three layers mean three operational stories. A fresh-install operator must learn which layer handles what.
- DB dump kept on the same VPS is a single-site risk — offsite replication is the deployment operator's responsibility.
- An export does not go back into the application. If the server and every backup are lost, the recovery is a one-off script.
- Removing per-entity endpoints is a breaking change on paper. No consumers, zero impact, but a large diff.
- Binary-layer durability depends on a storage provider (B2 per [ADR-0022](0022-binary-storage-b2-compliance-object-lock.md), #45) not yet integrated. Binary layer is aspirational until then; the decision stands but implementation is gated on that work.

## References

- [Kickoff](../project/kickoff.md) — §Done when (automated DB backup as goal), §Not Doing (backup-system expansion as non-goal)
- [ADR-0008](0008-vpn-first-network-access.md) — VPN-first threat model
- [ADR-0010](0010-first-run-admin-bootstrap.md) — how the first user is created on fresh installs absent a loaded envelope
- Issue [#230](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/230) — Layer 1 content set expanded to all user-meaningful business state (see top-of-doc 2026-05-22 update)
- [ADR-0017](0017-soft-delete-as-board-archive.md) — archived rows are business data and must round-trip
- Issue [#90](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/90) — seed.ts replacement and the "export all" open question
- Issue [#46](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/46) — DB-level backup + monitoring (second-layer tracker)
- Issue [#45](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/45) — B2 binary storage integration (third-layer tracker); see [ADR-0022](0022-binary-storage-b2-compliance-object-lock.md)
- Issue [#105](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/105) — role-scoped views; this ADR commits to `data:export` and introduced `data:restore` (removed 2026-12-29)
