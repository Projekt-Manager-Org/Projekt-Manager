# Data Model

---

## 5. Data Model

### 5.1 Project Entity

A job for one customer, moving through the workflow states. Behavior: [verification.md §15.12](verification.md#1512-projects).

| Field                        | Constraint                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                         | UUID                                                                                                                                                    |
| `number`                     | Non-empty, at most 20 characters; unique across all projects, archived ones included; immutable after creation                                          |
| `title`                      | Non-empty, at most 500 characters                                                                                                                       |
| `status`                     | A workflow state ([index.md §3](index.md#3-workflow-states)); changes only by transition                                                                |
| `statusChangedAt`            | When the project entered its state                                                                                                                      |
| `customerId`                 | An existing customer ([§5.6](#56-customer-entity)); immutable after creation ([AC-926](verification.md#1512-projects))                                  |
| `siteAddress`                | The work site (Baustelle): `street` (at most 200 characters), `zip` (20), `city` (200), all non-empty — or none, and the site is the customer's address |
| `plannedStart`, `plannedEnd` | Calendar dates (ISO 8601, no time); one range per project; an end needs a start and is not before it                                                    |
| `assignedWorkers`            | Distinct users with the worker role, active when assigned                                                                                               |
| `estimatedValue`             | EUR net, two decimals, at most 10 integer digits                                                                                                        |
| `notes`                      | Free text                                                                                                                                               |
| `deleted`                    | Archived ([ADR-0017](../adr/0017-soft-delete-as-board-archive.md))                                                                                      |
| `createdAt`, `updatedAt`     | Server time                                                                                                                                             |
| `createdBy`, `updatedBy`     | The acting user; empty once that user is deleted                                                                                                        |

The **next project number** is `<year>-<digits>` for the current calendar year in Germany: one more than the highest such number of any project, archived ones included, compared as a number, with at least as many digits as that one and at least three. Without one it is `<year>-001`. It is a suggestion and reserves nothing.

### 5.3 User Entity

A person who can sign in. A user changes their own `themePreference` and `pushMuted` by self-update ([AC-568](verification.md#154-authentication)) and their own password ([AC-547](verification.md#154-authentication)); the other editable fields are administrative. Behavior: [verification.md §15.13](verification.md#1513-user-management).

| Field                    | Constraint                                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | UUID                                                                                                                                         |
| `username`               | Not blank, at most 255 characters, unique; used to log in; immutable after creation                                                          |
| `displayName`            | Not blank, at most 255 characters                                                                                                            |
| `passwordHash`           | Salted slow hash ([AC-779](verification.md#1534-security-baseline)); never reaches a client ([AC-394](verification.md#1513-user-management)) |
| `roles`                  | One or more of the role set **[C]** ([api.md §14.3](api.md#143-authorization-rules))                                                         |
| `email`                  | Optional free text, at most 255 characters                                                                                                   |
| `active`                 | Default `true`; `false` means deactivated ([AC-555](verification.md#1513-user-management))                                                   |
| `themePreference`        | `light`, `dark` or `system` (follows the operating system); default `system` ([verification.md §15.19](verification.md#1519-theming))        |
| `pushMuted`              | Default `false`; mutes push delivery only ([§5.12](#512-push-subscription))                                                                  |
| `createdAt`, `updatedAt` | Server time                                                                                                                                  |
| `lastLoginAt`            | Time of the last successful login; empty before the first                                                                                    |
| `createdBy`, `updatedBy` | The acting user; empty for bootstrapped rows                                                                                                 |

**Password policy [C]** ([ADR-0006](../adr/0006-password-policy-nist-blocklist.md)): at least 8 characters, at most 72 UTF-8 bytes, not on the common-password blocklist.

### 5.4 Session

A login creates a session. It lasts until the next nightly session end **[C]** (default 03:00 in Germany); a user may hold any number of sessions at once. Token delivery and storage: [ADR-0005](../adr/0005-session-management-httponly-cookies.md). When sessions end: [verification.md §15.4](verification.md#154-authentication), [§15.13](verification.md#1513-user-management).

### 5.6 Customer Entity

A person or company the projects are for. Only `name` is required. Behavior: [verification.md §15.11](verification.md#1511-customer-management).

| Field                    | Constraint                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`                     | UUID                                                                                                                           |
| `name`                   | Not blank, at most 255 characters; not unique ([AC-865](verification.md#1511-customer-management))                             |
| `phone`                  | Free text, at most 100 characters                                                                                              |
| `email`                  | Free text, at most 255 characters                                                                                              |
| `ustId`                  | USt-IdNr., at most 50 characters; a reverse-charge invoice needs it on its recipient ([AC-697](verification.md#1530-invoices)) |
| `address`                | The billing address (Rechnungsadresse): `street` (at most 200 characters), `zip` (20), `city` (200), all non-empty — or none   |
| `notes`                  | Free text                                                                                                                      |
| `version`                | Concurrency token ([§6.4](#64-concurrency))                                                                                    |
| `createdAt`, `updatedAt` | Server time                                                                                                                    |
| `createdBy`, `updatedBy` | The acting user; empty once that user is deleted                                                                               |

### 5.8 Export Archive

The zip file an export produces: the deployment's business data and attachments, in plaintext, for a person to read without the application ([ADR-0018](../adr/0018-data-persistence-and-recovery-layered-strategy.md)). Behavior: [verification.md §15.14](verification.md#1514-data-exchange).

| Entry                                                  | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Übersicht.html`                                       | The business data as a page, below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Projekte/<projektnummer> <projekt-titel>/<dateiname>` | One file per attachment in `data.json`: its content as uploaded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Technik/data.json`                                    | The business data as data, below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Technik/manifest.json`                                | `{ manifestVersion: 2, appVersion, exportedAt, totalFiles, totalBytes, files: [{ zipPath, sizeBytes, sha256, attachmentId? }], missing: [{ attachmentId, projectId, fileName }] }` — `appVersion`: the commit the exporting application was built from, `null` when unknown; `files`: one entry per other file, `attachmentId` on attachments only; `totalFiles` and `totalBytes` sum `files`; `missing`: the attachments whose content could not be read ([AC-907](verification.md#1514-data-exchange)), and every invoice PDF the deployment has no record of, by its download name ([§6.6](#66-referential-integrity)) |

**Names.** Every folder and file name is valid on Windows, the names in a folder are distinct ignoring letter case, and no path is longer than 140 characters. A title or file name that does not fit is changed. A file name always ends in an extension of the file's type; one that does not gets it added. The overview and `data.json` carry the original.

**Overview.** `Übersicht.html` is in German and opens in a browser without the application or a network. Dates and times are German local time. It shows:

- that the archive must be unpacked before its files open;
- the time of the export and, if attachments are missing, how many of how many, each with its file name and project;
- the open invoices: `issued`, not a Storno, the project not in Erledigt, and no Abschlagsrechnung whose project has an `issued` final invoice that is not a Storno. Each with its number, whether it is an Abschlagsrechnung, issue date, customer, project, the project's state and gross total; and that incoming payments are not recorded there;
- every customer with name, phone, email, address, USt-IdNr. and notes;
- under each customer, every project with number, title, state, whether it is archived, site address, planned dates, estimated value, assigned workers and notes;
- under each project, its messages with author and time; its invoices with number, whether an Abschlagsrechnung, issue date, status as in the invoice list ([ui/invoices.md §8.16.1](ui/invoices.md#8161-list)), gross total and a link to the PDF — or, with no PDF in the archive, recipient, lines and deductions; its attachments, each a link with label and upload date, in three groups: documents by file name, photos as pictures, videos by file name with ▶;
- every project once more in a table, with number, title, customer and state;
- a search that leaves only the open invoices, customers and table rows holding every word typed;
- that the Papierkorb, the activity and the notification rules are not in the archive, that the archive is not encrypted, and that `Technik` is not needed for reading.

```typescript
interface ExportData {
  schema_version: 8;
  exported_at: string; // ISO 8601
  users: EnvelopeUser[]; // every user, inactive ones included
  company_profile: EnvelopeCompanyProfile[]; // exactly one
  customers: EnvelopeCustomer[]; // every field of §5.6 except `version`
  projects: EnvelopeProject[]; // every field of §5.1; archived projects included
  project_workers: { projectId: string; userId: string }[];
  project_messages: EnvelopeProjectMessage[];
  invoices: EnvelopeInvoice[]; // every status
  invoice_sequence: EnvelopeInvoiceSequence[];
  attachments: EnvelopeAttachment[]; // those with a file in the archive; never pending or in the Papierkorb
}

interface EnvelopeUser {
  id: string;
  username: string;
  displayName: string;
  roles: string[];
  email: string | null;
  active: boolean;
  themePreference: 'light' | 'dark' | 'system';
  pushMuted: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
}

interface EnvelopeCompanyProfile {
  id: string;
  companyName: string;
  address: { street: string; zip: string; city: string };
  taxId: string;
  ustId: string | null;
  iban: string | null;
  accentColor: string | null;
  footerText: string | null;
  defaultTaxMode: 'standard' | 'reverse_charge';
  updatedAt: string;
  updatedBy: string | null;
}

interface EnvelopeProjectMessage {
  id: string;
  projectId: string;
  text: string;
  createdAt: string;
  createdBy: string | null;
}

interface EnvelopeInvoice {
  id: string;
  projectId: string;
  type: 'final' | 'abschlag';
  status: 'draft' | 'issued' | 'cancelled';
  number: string | null;
  issueDate: string | null;
  performanceDate: string | null;
  taxMode: 'standard' | 'reverse_charge';
  profile: 'zugferd-en16931';
  issuer: InvoiceIssuerSnapshot; // §5.15
  recipient: InvoiceRecipientSnapshot; // §5.15
  lines: InvoiceLine[]; // §5.15
  deductions: InvoiceDeduction[]; // §5.15
  totals: InvoiceTotals; // §5.15
  cancellationOf: string | null; // the cancelled original, on a Storno only
  cancellationReason: string | null;
  renderedPdfBinaryDescriptorId: string | null; // the invoice's PDF: an `attachments` or a `missing` entry
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

interface EnvelopeInvoiceSequence {
  year: number;
  kind: 'invoice' | 'storno'; // §5.16
  nextValue: number;
  updatedAt: string;
}

interface EnvelopeAttachment {
  id: string;
  projectId: string;
  kind: 'photo' | 'video' | 'binary';
  label: AttachmentLabel; // §5.13
  fileName: string;
  mimeType: string;
  sizeBytes: number; // plaintext
  status: 'ready';
  createdAt: string;
  createdBy: string | null;
}
```

Fields keep their meaning from their entity in this chapter; timestamps are ISO 8601. Not in the archive: password hashes, sessions, push subscriptions, storage totals, backup status, notification rules, unread marks, the audit log and data exchange jobs.

### 5.9 Backup Status

The outcome of the latest backup run, of the latest drill that was not skipped, and of the latest status-mirror write; earlier outcomes are not kept. Behavior: [verification.md §15.22](verification.md#1522-backup-and-recovery).

| Field             | Meaning                                                                                |
| ----------------- | -------------------------------------------------------------------------------------- |
| `lastBackupAt`    | Time of the last backup run, whatever its outcome; `null` before the first             |
| `lastBackupOk`    | `true` when the last backup run uploaded a verified backup; `false` before the first   |
| `lastBackupError` | Why the last backup run failed; `null` when it succeeded                               |
| `lastDrillAt`     | Time of the last drill; `null` before the first                                        |
| `lastDrillOk`     | `true` when the last drill's restore matched its manifest; `null` before the first     |
| `lastDrillError`  | Why the last drill failed; `null` when it succeeded                                    |
| `mirrorError`     | Why the last status-mirror write failed; `null` before the first and once one succeeds |
| `updatedAt`       | Time of the last write                                                                 |

**Status mirror.** An unencrypted object in the off-site store, readable without the application ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)). It is a JSON object holding every field above except `mirrorError`, `null` when unset, times in ISO 8601; an error field names only the failing step and, for a mismatch, the table.

### 5.10 Audit Log Entity

One entry per recorded change to an audited entity — the `entityType` values below. Behavior: [verification.md §15.23](verification.md#1523-audit-log).

| Field                 | Meaning                                                                                                                                                                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createdAt`           | When the change took effect                                                                                                                                                                                                                                                   |
| `actorKind`           | `user` — a signed-in user made the change; `system` — no user did                                                                                                                                                                                                             |
| `actorId`             | The user who made the change; `null` for `system`, and once that user is deleted                                                                                                                                                                                              |
| `actorReason`         | For `system`: what made the change, e.g. `first-run-bootstrap`, `hidden-reaper`, `data_export`; `null` for `user`                                                                                                                                                             |
| `entityType`          | `project`, `customer`, `user`, `project_worker` (a worker's assignment to a project), `attachment`, `project_message`, `invoice`, `company_profile`, or `data_export` (an export job, [AC-332](verification.md#1514-data-exchange))                                           |
| `entityId`            | The changed entity; for `project_worker`, the project                                                                                                                                                                                                                         |
| `entityLabel`         | The entity's name when the change was recorded — for `project_worker`, the worker's; `null` when it has none                                                                                                                                                                  |
| `ancestorEntityLabel` | The name, when the change was recorded, of the project the entity belongs to: the project itself, or the project of a `project_worker`, `attachment`, `project_message` or `invoice`; `null` for every other type                                                             |
| `action`              | What happened — one of the actions below                                                                                                                                                                                                                                      |
| `payload`             | The change's details: for an update, each updated field before and after; for a creation, the values set; otherwise what the action records — e.g. a purged project's number and title, a job's counts or error. Never a password, an encryption key or the text of a message |

| Action                                                          | On                                                          | Meaning                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `create`                                                        | `project`, `customer`, `user`, `project_worker`, `invoice`  | Created                                                                                         |
| `update`                                                        | `project`, `customer`, `user`, `invoice`, `company_profile` | Changed                                                                                         |
| `delete`                                                        | `customer`, `user`, `project_worker`                        | Deleted                                                                                         |
| `archive`, `restore`                                            | `project`                                                   | Archived, restored from the archive ([ADR-0017](../adr/0017-soft-delete-as-board-archive.md))   |
| `purge`                                                         | `project`                                                   | Permanently deleted                                                                             |
| `transition:forward`, `transition:backward`                     | `project`                                                   | Status moved forward, backward                                                                  |
| `deactivate`, `reactivate`, `password-reset`, `password-change` | `user`                                                      | As named                                                                                        |
| `attachment:add`, `attachment:hide`, `attachment:restore`       | `attachment`                                                | Upload completed, moved to the Papierkorb, restored from it                                     |
| `attachment:purge`                                              | `attachment`                                                | Removed for good from the Papierkorb by the system ([AC-426](verification.md#1526-attachments)) |
| `message:add`                                                   | `project_message`                                           | Added                                                                                           |
| `invoice:delete`, `invoice:issue`, `invoice:cancel`             | `invoice`                                                   | Draft deleted, invoice issued, invoice cancelled                                                |
| `export_built`, `export_failed`                                 | `data_export`                                               | The job's outcome                                                                               |

### 5.11 Notification Rule

A rule names an event class and who receives a push, and for a project class an unread mark ([§5.20](#520-unread-mark)), when an event of it fires. The event classes are closed: users choose among them and never define one ([ADR-0023](../adr/0023-notification-rules-db-stored-closed-event-catalog.md)). Behavior: [verification.md §15.24](verification.md#1524-notifications).

| Field                    | Meaning                                                                  | Constraint                                                                             |
| ------------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `eventClass`             | What the rule fires on                                                   | One of the classes below                                                               |
| `stateFilter`            | `Ziel-Status`: the status a project moved to; empty = any                | Status-move classes only; a workflow state ([index.md §3](index.md#3-workflow-states)) |
| `roles`                  | Recipients: the users holding any of these roles                         | Roles of the role set ([index.md §4.2](index.md#42-roles))                             |
| `includeAssignedWorkers` | Recipients: the workers assigned to the event's project after the change | Project classes only                                                                   |
| `userIds`                | Recipients: these users                                                  | Each an active user when added to the rule                                             |
| `enabled`                | Only an enabled rule fires                                               | —                                                                                      |

A rule names at least one recipient: a role, the assigned workers, or a user. Rules may overlap; a user is still a recipient once ([AC-192](verification.md#1524-notifications)).

| Event class                   | Label **[C]**                    | Fires when                                                                                   | Project class |
| ----------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------- | ------------- |
| `project.transition_forward`  | `Projekt-Statuswechsel vorwärts` | A project's status moves forward (status move)                                               | yes           |
| `project.transition_backward` | `Projekt-Statuswechsel zurück`   | A project's status moves backward (status move)                                              | yes           |
| `project.archived`            | `Projekt archiviert`             | A project is archived                                                                        | yes           |
| `project.assignment_changed`  | `Mitarbeiter-Zuweisung geändert` | A save changes a project's assigned workers — once, however many change                      | yes           |
| `project.attachment_added`    | `Datei hinzugefügt`              | An upload to a project completes                                                             | yes           |
| `project.message_added`       | `Nachricht hinzugefügt`          | A message is added to a project                                                              | yes           |
| `backup.failed`               | `Backup-Warnung`                 | The backup badge is amber or red([AC-663](verification.md#1533-threshold-monitor))           | no            |
| `disk.threshold_reached`      | `Speichergrenze erreicht`        | Stored data reaches the storage warn band ([AC-667](verification.md#1533-threshold-monitor)) | no            |

Deleting a user fires `project.assignment_changed` for each project they were assigned to, except archived ones.

### 5.12 Push Subscription

A device a user registered for their pushes. A user may register several devices; a device belongs to one user at a time ([AC-656](verification.md#1524-notifications)). Behavior: [verification.md §15.24](verification.md#1524-notifications).

### 5.13 Attachment

A file attached to a project. Its content lives encrypted in object storage ([ADR-0018](../adr/0018-data-persistence-and-recovery-layered-strategy.md) Layer 3, [ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)). Behavior: [verification.md §15.26](verification.md#1526-attachments).

| Field                                             | Constraint                                                                                                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                              | UUID                                                                                                                                                      |
| `projectId`                                       | The owning project                                                                                                                                        |
| `status`                                          | `pending` (upload not complete) → `ready` ⇄ `hidden` (in the Papierkorb)                                                                                  |
| `label`                                           | One of `angebot`, `auftragsbestaetigung`, `rechnung`, `aufmass`, `foto`, `sonstiges`; German names **[C]**                                                |
| `mimeType`                                        | One of `image/jpeg`, `image/png`, `image/webp`, `video/mp4`, `application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |
| `kind`                                            | `photo` for the three image types, `video` for `video/mp4`, `binary` otherwise                                                                            |
| `fileName`                                        | Non-empty, at most 255 characters; no control character (`\x00`–`\x1F`, `\x7F`), no `/` or `\`                                                            |
| `sizeBytes`                                       | Declared plaintext size of the original; at most the per-file cap **[C]**, for a video the video cap **[C]**, in force at upload                          |
| `ciphertextSizeBytes`, `ciphertextThumbSizeBytes` | Stored (encrypted) size of the original and of a photo's or video's thumbnail; the thumbnail at most the thumbnail cap **[C]** in force at upload         |
| `hiddenAt`                                        | When it was hidden — for one moved at start, when its stored content was hidden ([AC-802](verification.md#1526-attachments)); set only while `hidden`     |
| `createdAt`                                       | Upload time                                                                                                                                               |
| `createdBy`                                       | The uploading user, from the session, never from the request                                                                                              |

**Deploy-probe namespace.** Storage keys under `__probe/` hold deploy-preflight sentinels, not attachments.

### 5.14 Storage Usage

Deployment-wide totals over the attachments of every project ([§5.13](#513-attachment)), invoice PDFs included. Behavior: [verification.md §15.29](verification.md#1529-storage-usage).

| Total      | Sum of                                             | Over attachments with `status` |
| ---------- | -------------------------------------------------- | ------------------------------ |
| Visible    | `sizeBytes`                                        | `ready`                        |
| Papierkorb | `sizeBytes`                                        | `hidden`                       |
| Stored     | `ciphertextSizeBytes` + `ciphertextThumbSizeBytes` | `ready` or `hidden`            |

### 5.15 Invoice Entity

A bill for a project's work, issued as an e-invoice. Two types: an **Abschlagsrechnung** bills part of the price before the work is accepted; a **final invoice** bills the whole work, less what was received on the project's Abschlagsrechnungen. A project may have several — Abschlagsrechnungen, a final invoice, their Stornos, a corrected invoice. Behavior: [verification.md §15.30](verification.md#1530-invoices). Design: [ADR-0026](../adr/0026-invoices-immutability-and-zugferd.md).

| Field                    | Constraint                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | UUID                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `projectId`              | The billed project                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `type`                   | `final` or `abschlag`; fixed from creation ([AC-933](verification.md#1530-invoices)). A Storno has its original's                                                                                                                                                                                                                                                                                                                               |
| `status`                 | `draft` → `issued` → `cancelled`. A Storno is born `issued` and stays so                                                                                                                                                                                                                                                                                                                                                                        |
| `number`                 | Empty on a draft. `RE-YYYY-NNNN` for an invoice, `ST-YYYY-NNNN` for a Storno: the issue year, then the sequence value ([§5.16](#516-invoice-sequence-entity)) in at least four digits                                                                                                                                                                                                                                                           |
| `cancellationOf`         | On a Storno, its original; empty otherwise                                                                                                                                                                                                                                                                                                                                                                                                      |
| `recipient`              | `name`, at most 255 characters; `address`, counting as one field — `street` (at most 200 characters), `zip` (20), `city` (200); `ustId` (USt-IdNr.), at most 50 characters. Surrounding whitespace, and blank versus absent, make no difference to whether a field differs from the customer's. A field that holds the customer's value follows the customer ([AC-523](verification.md#1530-invoices), [AC-543](verification.md#1530-invoices)) |
| `lines`                  | At most 500                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `lines[].description`    | 1 to 1000 characters                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `lines[].quantity`       | Greater than 0                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `lines[].unit`           | Free text, at most 100 characters — `Stück`, `h`, `m²`, `pauschal`, …                                                                                                                                                                                                                                                                                                                                                                           |
| `lines[].unitPrice`      | EUR net of VAT; at least 0, at most 4 decimals. Negated on a Storno                                                                                                                                                                                                                                                                                                                                                                             |
| `lines[].taxRate`        | Percent: `7` or `19` under `standard`; `0`, `7` or `19` under `reverse_charge`                                                                                                                                                                                                                                                                                                                                                                  |
| `lines[].lineTotal`      | `quantity × unitPrice`, rounded                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `deductions`             | On a final invoice, one per Abschlagsrechnung of the project that is `issued` or `cancelled` and not a Storno ([AC-934](verification.md#1530-invoices)). Empty on an Abschlagsrechnung                                                                                                                                                                                                                                                          |
| `deductions[].invoiceId` | The Abschlagsrechnung; with its `number` and `issueDate`                                                                                                                                                                                                                                                                                                                                                                                        |
| `deductions[].cancelled` | Whether it was cancelled when the user was shown it                                                                                                                                                                                                                                                                                                                                                                                             |
| `deductions[].received`  | EUR including VAT, received on it, a Bauabzugsteuer (§48 EStG) the customer withheld included: 0 up to its gross total, at most 2 decimals. Default: its gross total, 0 if it is cancelled                                                                                                                                                                                                                                                      |
| `deductions[].perRate[]` | Per tax rate of the Abschlagsrechnung: `taxRate`, `net`. `received` is split over the rates, lowest first, in proportion to their gross amounts, each share rounded, the last taking the rest; `net` is the share without its VAT, rounded. Under `reverse_charge` one entry with `taxRate` 0 and `net` equal to `received`. `net` is negated on a Storno                                                                                       |
| `taxMode`                | `standard` or `reverse_charge`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `performanceDate`        | The Leistungsdatum (§14 UStG); a calendar date. On an Abschlagsrechnung the expected one                                                                                                                                                                                                                                                                                                                                                        |
| `issueDate`              | Set at issuance ([AC-690](verification.md#1530-invoices))                                                                                                                                                                                                                                                                                                                                                                                       |
| `issuer`                 | Set at issuance from the company profile ([§5.17](#517-company-profile-entity)): `companyName`, `address`, `taxId`, `ustId`, `iban`, `footerText`                                                                                                                                                                                                                                                                                               |
| `profile`                | `zugferd-en16931`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `totals.perRate[]`       | Under `standard`, per tax rate of the lines and of the deductions' `net` other than 0: `taxRate`, `netSubtotal` (the line totals less the deductions' `net`), `taxAmount` (`netSubtotal × taxRate / 100`, rounded). Empty under `reverse_charge`                                                                                                                                                                                                |
| `totals.netGrandTotal`   | Sum of the line totals, less the deductions' `net`                                                                                                                                                                                                                                                                                                                                                                                              |
| `totals.taxGrandTotal`   | Sum of the per-rate tax amounts; 0 under `reverse_charge`                                                                                                                                                                                                                                                                                                                                                                                       |
| `totals.grossGrandTotal` | Net plus tax                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cancellationReason`     | On a Storno, the user's reason; at most 2000 characters                                                                                                                                                                                                                                                                                                                                                                                         |
| `version`                | Concurrency token ([§6.4](#64-concurrency))                                                                                                                                                                                                                                                                                                                                                                                                     |
| `createdAt`, `updatedAt` | Server time                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `createdBy`, `updatedBy` | The acting user                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Amounts.** Computed on decimal values. Rounding is to 2 decimals, half away from zero, so a negated input rounds to the negated result. Every amount is finite.

**Required to issue.** `performanceDate`, except on an Abschlagsrechnung; at least one line; the recipient's `name` and complete `address`; under `reverse_charge`, the recipient's `ustId`.

**Rendered document** — one per issued invoice and Storno:

- A PDF/A-3 with an embedded `factur-x.xml` in the ZUGFeRD EN 16931 (Comfort) profile, CII syntax.
- Shows the issuer with the brand logo ([AC-850](verification.md#1520-branding)), the recipient, number, issue and performance date, the lines with `quantity` and `unitPrice` unrounded, and the totals. The IBAN when `issuer.iban` is set; `issuer.footerText` at the foot; rules in the profile's accent color ([§5.17](#517-company-profile-entity)).
- `standard`: VAT per line and the per-rate breakdown. `reverse_charge`: no VAT, and `Steuerschuldnerschaft des Leistungsempfängers gemäß § 13b UStG.`
- An Abschlagsrechnung is titled `Abschlagsrechnung`. It and its Storno state in place of the performance date, in the XML as a note only: `Voraussichtliches Leistungsdatum: <DD.MM.YYYY>` or, without a `performanceDate`, `Leistungszeitpunkt noch nicht vereinbart`.
- A final invoice with a deduction other than 0 shows the sum of its line totals, then per deduction and rate with a `net` other than 0 `abzgl. Abschlagsrechnung <number> vom <DD.MM.YYYY>` with that `net` and, under `standard`, the rate, then the totals. It shows neither gross amount nor VAT of a deduction ([ADR-0026 § Abschlagsrechnungen](../adr/0026-invoices-immutability-and-zugferd.md#abschlagsrechnungen)). In the XML each is a line.
- A Storno names its original's number and issue date — in the text and as the preceding-invoice reference (EN 16931 BT-25, BT-26).
- XML amounts are signed: as stored for a final invoice (type code `380`) and an Abschlagsrechnung (`386`), negated for a Storno (`381`), lines, deductions, per-rate bands and totals alike. A negative unit price renders as a negative quantity at the positive price (EN 16931 BR-27).
- XML units are UN/ECE codes: that of `lines[].unit` where the system knows it, else `C62` (piece).
- In the XML, a vertical tab (a line break pasted from Word) or form feed becomes a line feed; any other character XML 1.0 forbids becomes U+FFFD.
- Downloaded as `<number>_<recipient name>.pdf`, the name reduced to characters safe in a file name; `<number>.pdf` without one.

**Export archive** — the bookkeeper's export ([AC-717](verification.md#1530-invoices)):

- A zip named `Rechnungen_<scope>_<YYYY-MM-DD>.zip` — the export date in Germany — scope `auswahl` for a selection, else the filtered year or `alle`. At most 5000 invoices ([AC-718](verification.md#1530-invoices)).
- One `<number>.pdf` per invoice: its document as stored.
- `manifest.csv`: UTF-8 with byte-order mark, `;`-separated, CRLF line ends. Columns `Nr.`, `Datum` (DD.MM.YYYY), `Empfänger`, `Netto`, `USt`, `Brutto` (decimal comma, 2 decimals), `Status` (`Ausgestellt`, `Storniert`, `Storno`), `Art` (`Rechnung`, `Abschlagsrechnung`; a Storno's is its original's); one row per invoice, by issue date, then number, oldest first. Where a spreadsheet would read a recipient name as a formula, a `'` neutralizes it.

### 5.16 Invoice Sequence Entity

One counter per calendar year and kind — `invoice` for `RE-` numbers, `storno` for `ST-` numbers. Each starts at 1; only a committed issuance uses a value ([AC-694](verification.md#1530-invoices)), and only a restore skips values ([§6.13](#613-gapless-sequence-allocation)).

### 5.17 Company Profile Entity

The issuing company's identity, printed on every invoice. Exactly one exists ([AC-721](verification.md#1531-company-profile)). Behavior: [verification.md §15.31](verification.md#1531-company-profile). Screen: [ui/invoices.md §8.16.4](ui/invoices.md#8164-company-profile).

| Field                    | Constraint                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `companyName`            | Required; at most 200 characters                                                                                                                                          |
| `address`                | `street` (at most 200 characters), `zip` (20), `city` (200); all required                                                                                                 |
| `taxId`                  | Steuernummer; required; at most 50 characters                                                                                                                             |
| `ustId`                  | USt-IdNr.; required ([ADR-0026 § Compliance boundary](../adr/0026-invoices-immutability-and-zugferd.md#compliance-boundary)); at most 50 characters                       |
| `iban`                   | At most 50 characters                                                                                                                                                     |
| `accentColor`            | `#RGB` or `#RRGGBB`; colors the rendered invoice only. Unset: the light brand accent **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)) |
| `footerText`             | At most 2000 characters                                                                                                                                                   |
| `defaultTaxMode`         | `standard` or `reverse_charge`; pre-fills new drafts ([AC-683](verification.md#1530-invoices)). `standard` on a new deployment                                            |
| `version`                | Concurrency token ([§6.4](#64-concurrency))                                                                                                                               |
| `updatedAt`, `updatedBy` | Server time; the acting user                                                                                                                                              |

Required means non-empty. The stored profile can still lack one — on a new deployment; issuing then fails ([AC-698](verification.md#1530-invoices)). The brand logo is deploy-time branding, not part of the profile ([architecture.md §12.2](architecture.md#122-company-configurable-settings)).

### 5.18 Data Exchange Job

One export run. Behavior: [verification.md §15.14](verification.md#1514-data-exchange).

| Field          | Constraint                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`       | `pending` (created) → `running` → `ready`; any in-progress job can end `failed`. In progress: `pending` or `running`; ended: `ready` or `failed` |
| Progress       | Files and bytes done and in total; the current item                                                                                              |
| `errorDetail`  | The failure reason; set only when `failed`                                                                                                       |
| `missingFiles` | The attachments missing from the archive, each with file name and project; empty unless `ready`                                                  |

### 5.19 Project Message

A message on a project. Only ever added: no user can change or delete one. Behavior: [verification.md §15.35](verification.md#1535-project-messages).

| Field       | Constraint                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `id`        | UUID                                                                                                        |
| `projectId` | The project                                                                                                 |
| `text`      | Plain text with line breaks; at most 2,000 characters (Unicode code points), at least one of them not blank |
| `createdAt` | When the server stored it                                                                                   |
| `createdBy` | The author, from the session, never from the request; `null` once that user is deleted                      |

### 5.20 Unread Mark

Marks a project as unread for a user, from an event ([AC-927](verification.md#1524-notifications)) until they view the project ([AC-929](verification.md#1524-notifications)). It holds no time. Behavior: [verification.md §15.24](verification.md#1524-notifications).

---

## 6. Persistence Principles

### 6.3 Record Identity

Every record has an ID that never changes and carries no meaning — no state, date or company data.

### 6.4 Concurrency

Saving a customer or the company profile, and saving, discarding or issuing an invoice draft, carries the `version` last loaded, so a stale change is refused ([AC-375](verification.md#1517-data-integrity), [AC-381](verification.md#1517-data-integrity), [AC-546](verification.md#1530-invoices)); a stale project transition is refused too ([AC-94](verification.md#1517-data-integrity)). A project edit is never refused as stale ([AC-770](verification.md#1517-data-integrity)). Which refusal a stale change reports when its target is also archived or frozen: [AC-763](verification.md#1517-data-integrity).

### 6.6 Referential Integrity

No record refers to a record that does not exist, except where a deleted record may still be named: by an audit entry ([§5.10](#510-audit-log-entity), [AC-642](verification.md#1523-audit-log)), by a notification rule's recipients ([AC-203](verification.md#1524-notifications)), and by a user's own `createdBy` / `updatedBy` ([AC-567](verification.md#1513-user-management)). An invoice still names its PDF when an operator has removed the file's record ([§5.8](#58-export-archive)).

### 6.13 Gapless Sequence Allocation

- An invoice number, once issued, is never issued again (§14 Abs. 4 Nr. 4 UStG); a gap is acceptable only after a restore.
- After a database restore, numbering advances past every number that may have been issued since the backup ([AC-368](verification.md#1522-backup-and-recovery)).

### 6.14 Immutability of Issued Invoices

- An issued or cancelled invoice is never changed or deleted, except an issued one becoming cancelled ([AC-708](verification.md#1530-invoices)). A correction is a Storno and a new invoice. Its document stays as rendered, under the invoice lock ([AC-710](verification.md#1530-invoices)).
- Drafts carry no number and are not protected.
