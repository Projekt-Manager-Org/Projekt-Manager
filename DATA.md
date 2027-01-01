# Data — Persistence and Recovery

Bird's-eye map of how data survives in this system. This file is a navigation aid; all procedures, schemas, and rationale live in the files linked below.

The kickoff commits to automated DB backup ([kickoff § Done when](docs/project/kickoff.md#done-when-final-product)) but declares "a backup concept and system beyond that" out of scope ([kickoff § Not Doing](docs/project/kickoff.md#not-doing)). The design here is framed accordingly — **mitigation of an unreliable project, not long-term archaeology.** Recovery beyond the retention window relies on the operating company's own backup concept ([Betriebsverantwortung](docs/compliance/betriebsverantwortung.md)).

---

## Three layers

Each class of data has different size, portability, and durability properties, so each gets its own tool and its own verification story. The layers are **complementary, not substitutes** — see [ADR-0018](docs/adr/0018-data-persistence-and-recovery-layered-strategy.md) for why.

| Layer                      | Captures                                                                                    | Trigger                    | Off-site                                                                                          | Status  |
| -------------------------- | ------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------- | ------- |
| **1 — Business data**      | Users, company profile, customers, projects, assignments, messages, invoices, archived rows | Manual UI export           | No (file download)                                                                                | Shipped |
| **2 — Full DB state**      | Everything in PostgreSQL (the Layer 1 set plus sessions, audit log, schema)                 | Scheduled, automatic       | Yes (encrypted with `age`, B2)                                                                    | Shipped |
| **3 — Binary attachments** | Uploaded files (photos, videos, Aufmaß, PDFs, DOCX)                                         | Continuous (presigned PUT) | Provider-owned (B2 versioning + Object Lock), client-side encryption per blob (`age`-wrapped DEK) | Shipped |

---

## Layer 1 — Business data (portability, not DR)

A copy to keep, readable without the system. It does not go back into the application: what it helps with is in [Ways back](#ways-back).

Started in the **Daten** view, built by a **server-side asynchronous job**: a zip with a page to read (`Übersicht.html`), every `status='ready'` attachment as a plaintext file in its project's folder, and under `Technik` the same data as `data.json` and a manifest with each file's SHA-256. An attachment that cannot be read is named as missing instead of failing the export ([AC-907](docs/spec/verification.md#1514-data-exchange)). Without room for the archive on the server's disk, the export fails and says so ([AC-915](docs/spec/verification.md#1514-data-exchange)). The archive stages only on the VPS, inside the trust radius — never on B2, per [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md).

**Before a full export:** it takes about 50 to 65 minutes per 10,000 photos. The server needs as much free disk as the **Daten** view shows under `Sichtbar`, plus 500 MB; that is about 6 GB per 10,000 photos of 0.6 MB. Measured:

| Files  | Archive | Time    | Server               |
| ------ | ------- | ------- | -------------------- |
| 20,106 | 12 GB   | 102 min | otherwise idle       |
| 20,755 | 12.2 GB | 135 min | busy with other work |

- **Rationale and scope:** [ADR-0018](docs/adr/0018-data-persistence-and-recovery-layered-strategy.md), [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md) (full-account export)
- **Behavior:** [spec verification.md §15.14 — Data Exchange](docs/spec/verification.md#1514-data-exchange)
- **UI:** [spec ui/daten.md — Daten view](docs/spec/ui/daten.md#811-daten-view)
- **Archive format:** [spec data-model.md §5.8](docs/spec/data-model.md#58-export-archive)
- **Code:** `src/server/services/`: `ExportService.ts` (business data), `takeout-export-runner.ts` and `takeout-export-builder.ts` (the job and its archive), `DataExchangeJobService.ts` (job state)

Sessions and password hashes are left out. The archive is plaintext: encrypt it before it leaves the machine it was downloaded to.

---

## Layer 2 — Full DB state (the DR anchor)

Scheduled encrypted `pg_dump` → B2, in a bucket of its own. Every run is verified on-create (Tier 1); whenever the operator's decryption key is loaded on the VPS, every run is also verified on-cycle (Tier 2). A freshness badge on every view of a signed-in owner surfaces failure loudly.

- **Design rationale:** [ADR-0020](docs/adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)
- **Contract:** [spec verification.md §15.22](docs/spec/verification.md#1522-backup-and-recovery)
- **Operator procedures:** [docs/ops/backup/](docs/ops/backup/overview.md) — setup, recovery, drills, troubleshooting
- **Code:** `src/server/services/{backup,backup-drill,ephemeralPg,backupStorage}.ts`; shell wrappers in `scripts/backup/`

**Retention is linear, not GFS.** No weekly/monthly promotion. Canonical values and scope rationale: [ADR-0020 §Retention](docs/adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention).

---

## Layer 3 — Binary attachments (provider-enforced durability + client-side encryption)

Uploaded files live on Backblaze B2. The app key cannot destroy versions; "deletion" surfaced to users is a hide on the versioned bucket, real destruction is a provider-side lifecycle action only. A finite-window Compliance Object Lock backstop catches operator-side mistakes during the first `R` days of every version. Boot-time bucket-shape, capability self-tests, and binary-identity probe refuse to start on drift.

- **Design rationale:** [ADR-0022](docs/adr/0022-binary-storage-b2-compliance-object-lock.md) (durability), [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md) (confidentiality)
- **Contract:** [spec data-model.md §5.13](docs/spec/data-model.md#513-attachment), [verification.md §15.26](docs/spec/verification.md#1526-attachments)
- **Operator procedure:** [docs/ops/object-storage-provisioning.md](docs/ops/object-storage-provisioning.md) — B2 bucket setup, capability-restricted app key, storage emulator parity; [docs/ops/binary-key/](docs/ops/binary-key/) — binary `age` identity provisioning, paste, and drill
- **Code:** `src/server/services/AttachmentService.ts`, `src/server/services/KeyEnvelopeService.ts`, `src/server/storage/{client,safety}.ts`, `src/server/services/attachment-orphan-reaper.ts`

**Client-side encryption (shipped).** Unreadable to the storage provider, not to the server ([ADR-0024 § Trust model](docs/adr/0024-client-side-encryption-of-binary-attachments.md#trust-model)). Per blob, the browser generates a fresh 32-byte AES-256-GCM data-encryption key via `crypto.getRandomValues`, encrypts the bytes locally (nonce-prefixed ciphertext, 16-byte auth tag), and sends the DEK material to the server at init. The server wraps the DEK with the operator's active binary `age` public recipient and persists the wrapped envelope as `wrappedDek` (and, for photos, `wrappedThumbDek`) on the attachment row; the unwrapped DEK is never persisted. Each object also carries its own envelope in its body header, so it decrypts with the identity alone — the recovery path when a Layer 2 restore drops the row ([recovery.md](docs/ops/backup/recovery.md)). The matching private keyring lives only in tmpfs on the VPS, pasted by the operator after every reboot — same operational pattern as the Layer 2 backup identity (ADR-0020), independent keypair, independent `BINARY_AGE_RECIPIENT`. A same-origin Service Worker intercepts attachment URLs at a synthetic origin (`/encrypted-storage/<projectId>/<attachmentId>.<variant>`), fetches ciphertext from B2 via a presigned GET plus the per-request unwrapped DEK from the server, and serves plaintext bytes back to `<img>`, `<iframe>`, and download consumers transparently. B2 sees only ciphertext, the wrapped envelopes and invoice numbers; SSE-B2 is **not** an uplift — its keys are provider-held and do not close the same threat surface. The wrapped-envelope columns are schema-level audit-excluded. See [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md).

**Custody and recovery — binary `age` identity.** After a key rotation the loaded file is a keyring: the active identity plus every retired one, kept while anything wrapped to it exists ([rotation.md](docs/ops/binary-key/rotation.md)). The working copy lives in the operator's password manager; off-system copies are recommended and kept by the operating company ([Key custody](docs/ops/index.md#key-custody)), independent of the backup identity. A monthly operator-side drill ([drills.md](docs/ops/binary-key/drills.md)) decrypts a live object with one custody copy through the recovery tool — ADR-0020's Tier 2 cadence — cycling through the copies. Loss of the binary identity is **unrecoverable customer deliverables** — worse blast radius than backup-key loss, since binaries are work-product (Aufmaß, photos, signed offers), not recovery artifacts.

---

## Ways back

| Situation                               | Way back                                                                                                                                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database lost or corrupt, or new server | Encrypted backup ([recovery.md](docs/ops/backup/recovery.md)); the attachments are still in B2                                                                                                                    |
| Only the data wanted, not the system    | The backup as a plain Postgres dump ([recovery.md](docs/ops/backup/recovery.md#only-the-data))                                                                                                                    |
| Schema change                           | Reset ([recover-from-schema-change.md](docs/ops/recover-from-schema-change.md)); migrations come with [#542](https://github.com/Projekt-Manager-Org/Projekt-Manager/issues/542)                                   |
| A few files or records lost             | Open the export, upload the files or enter the records again                                                                                                                                                      |
| Storage key lost                        | The database is intact; take the files from the export and upload them again ([binary-key/recovery.md](docs/ops/binary-key/recovery.md)). Keep the export: an invoice PDF cannot be attached to its invoice again |
| Server and every backup lost            | Only the export is left: a one-off script, below                                                                                                                                                                  |

**From the export alone.** No script exists; it would be written when needed. `ImportService` loads the export's `data.json` into an empty database, with one password for all users: load it before the [admin bootstrap](docs/adr/0010-first-run-admin-bootstrap.md) creates a user, and set new passwords before anyone gets access. The script adds: reading the archive, encrypting the files and uploading them with their `attachments` rows, and advancing the invoice numbering past invoices issued since the export ([data-model.md §6.13](docs/spec/data-model.md#613-gapless-sequence-allocation)). It needs an export of the current `schema_version`, or the code that wrote it.

---

## Operator entry points

| I need to…                              | Start here                                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand the concept                  | This file                                                                                                                                                                       |
| Bring Layer 2 up on a fresh VPS         | [ops/backup/setup.md](docs/ops/backup/setup.md)                                                                                                                                 |
| Restore the DB from an encrypted backup | [ops/backup/recovery.md](docs/ops/backup/recovery.md)                                                                                                                           |
| Run the monthly verification drill      | [ops/backup/drills.md](docs/ops/backup/drills.md)                                                                                                                               |
| Diagnose a broken backup service        | [ops/backup/troubleshooting.md](docs/ops/backup/troubleshooting.md)                                                                                                             |
| See the full Layer 2 design             | [ADR-0020](docs/adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)                                                                                           |
| Provision the Layer 3 B2 bucket + key   | [ops/object-storage-provisioning.md](docs/ops/object-storage-provisioning.md)                                                                                                   |
| Provision the Layer 3 binary key        | [ops/binary-key/](docs/ops/binary-key/)                                                                                                                                         |
| See the full Layer 3 design             | [ADR-0022](docs/adr/0022-binary-storage-b2-compliance-object-lock.md) (durability), [ADR-0024](docs/adr/0024-client-side-encryption-of-binary-attachments.md) (confidentiality) |
| Export all data (text + attachments)    | UI → Daten view                                                                                                                                                                 |

---

## Related top-level docs

- [ARCHITECTURE.md](ARCHITECTURE.md) — code navigation guide; Links table points back here.
- [CONTRIBUTING.md](CONTRIBUTING.md) — workflow, conventions, security-audit trigger.
- [README.md](README.md) — project intro.
