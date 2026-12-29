/**
 * Unified data-exchange contract (ADR-0018, data-model.md §5.8).
 *
 * Canonical types shared between server and UI. Lives in the domain layer
 * so both halves can import it without violating the eslint.config.js
 * layer boundary (UI cannot import from src/server/**).
 */

import type { WorkflowState } from '@/config/stateConfig';
import type { ThemePreference } from '@/config/themeStorage';
import type { Address } from './types';
import type {
  InvoiceIssuerSnapshot,
  InvoiceLine,
  InvoiceProfile,
  InvoiceRecipientSnapshot,
  InvoiceSequenceKind,
  InvoiceStatus,
  InvoiceTotals,
  TaxMode,
} from './invoice';

/**
 * Monotonic envelope-format version. Imports reject any mismatch outright —
 * no format-migration code (ADR-0018). Bumped to `3` when the envelope
 * expanded to cover all user-meaningful business state (issue #230): the
 * `users`, `company_profile`, `invoices`, and `invoice_sequence` slots
 * were added, and `customers.ustId` was filled in (pre-existing drift —
 * the schema has carried the field since invoicing landed). Bumped to `4`
 * when `company_profile.logoBinaryDescriptorId` was dropped (issue #189) —
 * the logo moved to the deploy-time branding config, so the column and its
 * envelope slot no longer exist. Bumped to `5` with the `project_messages`
 * slot. Envelopes below the current version are
 * not consumable on the importing instance and are rejected via
 * SCHEMA_VERSION_MISMATCH.
 */
export const SCHEMA_VERSION = 5;

export interface EnvelopeCustomer {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: Address | null;
  ustId: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface EnvelopeProject {
  id: string;
  number: string;
  title: string;
  status: WorkflowState;
  statusChangedAt: string;
  customerId: string;
  /**
   * Baustellen-/Leistungsadresse — distinct from the customer's
   * Rechnungsadresse (`EnvelopeCustomer.address`). Null means the site
   * is at the customer's billing address (data-model.md §5.1).
   */
  siteAddress: Address | null;
  plannedStart: string | null;
  plannedEnd: string | null;
  estimatedValue: string | null;
  notes: string | null;
  deleted: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface EnvelopeAssignment {
  projectId: string;
  userId: string;
}

/**
 * Attachment row in the export envelope — `status = 'ready'` only per
 * data-model.md §5.8. Bytes remain storage-owned (ADR-0018); this
 * envelope carries only the metadata row.
 *
 * Crypto fields (`wrappedDek`, `wrappedThumbDek`, `wrappedDekVersion`),
 * opaque storage keys (`originalKey`, `thumbKey`), and ciphertext sizes
 * (`ciphertextSizeBytes`, `ciphertextThumbSizeBytes`) are NOT carried
 * on the envelope: they are not consumable on the importing instance,
 * and the wrapped envelopes additionally remain inside the exporting
 * instance's confidentiality boundary (ADR-0024). The import job
 * re-encrypts each attachment server-side under the importing
 * instance's recipient (AC-594).
 */
export interface EnvelopeAttachment {
  id: string;
  projectId: string;
  status: 'ready';
  kind: 'photo' | 'binary';
  label: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  createdBy: string | null;
}

/**
 * User row in the envelope. Issue #230: `users` round-trips through Layer 1
 * so an export → import on a fresh install reproduces the operator's user
 * set without an out-of-band password-reset pass. `passwordHash` ships
 * verbatim — the salted hash is no more PII-sensitive than the addresses
 * and invoice line items already in the artifact, and excluding it would
 * break the round-trip. See data-model.md §5.3 for field semantics.
 */
export interface EnvelopeUser {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  roles: string[];
  email: string | null;
  active: boolean;
  themePreference: ThemePreference;
  pushMuted: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
}

/**
 * Singleton company-profile row. The wire shape mirrors `CompanyProfile`
 * (domain/invoice.ts) but is duplicated here so the envelope contract
 * evolves independently of the API read shape — same pattern as
 * `EnvelopeCustomer` vs. the read-side `Customer`. The company logo is
 * NOT carried here: it is a deploy-time branding asset
 * (`BRANDING.mark.logo`, ADR-0001), not per-installation business data.
 * See data-model.md §5.17 and ADR-0026.
 */
export interface EnvelopeCompanyProfile {
  id: string;
  companyName: string;
  address: { street: string; zip: string; city: string };
  taxId: string;
  ustId: string | null;
  iban: string | null;
  accentColor: string | null;
  footerText: string | null;
  defaultTaxMode: TaxMode;
  updatedAt: string;
  updatedBy: string | null;
}

/**
 * Immutable issued invoice snapshot. Every contributing value (issuer,
 * recipient, lines, totals, profile) is frozen on the row at issuance
 * (ADR-0026, data-model.md §5.15). Storno rows
 * carry a non-null `cancellationOf`; the importer inserts non-Storno
 * rows first and Storno rows second to satisfy the self-FK without
 * needing a deferrable constraint. `renderedPdfBinaryDescriptorId`
 * references an attachment row carried by the takeout-zip binary leg.
 */
export interface EnvelopeInvoice {
  id: string;
  projectId: string;
  status: InvoiceStatus;
  number: string | null;
  issueDate: string | null;
  performanceDate: string | null;
  taxMode: TaxMode;
  profile: InvoiceProfile;
  issuer: InvoiceIssuerSnapshot;
  recipient: InvoiceRecipientSnapshot;
  lines: InvoiceLine[];
  totals: InvoiceTotals;
  cancellationOf: string | null;
  cancellationReason: string | null;
  renderedPdfBinaryDescriptorId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

/**
 * Year-scoped gapless invoice-number counter. Round-trips alongside the
 * invoice rows so the importing instance allocates the next number
 * correctly without observing the imported invoice set (data-model.md
 * §5.16, ADR-0026 §Data model). One row per (year, kind).
 */
export interface EnvelopeInvoiceSequence {
  year: number;
  kind: InvoiceSequenceKind;
  nextValue: number;
  updatedAt: string;
}

export interface EnvelopeProjectMessage {
  id: string;
  projectId: string;
  text: string;
  createdAt: string;
  createdBy: string | null;
}

export interface Envelope {
  schema_version: number;
  exported_at: string;
  /**
   * Users — every row in the `users` table, including inactive accounts.
   * Issue #230: `users` round-trips through Layer 1 so the importing
   * instance reproduces the operator's user set. `passwordHash` ships
   * verbatim per the threat-model note in issue #230 (the artifact is
   * already plaintext owner-only PII).
   */
  users: EnvelopeUser[];
  /**
   * Singleton company-profile row. Always exactly one element — the row
   * is pre-seeded by the baseline migration and the schema enforces a
   * singleton CHECK + UNIQUE. The envelope carries it as an array for
   * uniformity; the importer validates `length === 1`.
   */
  company_profile: EnvelopeCompanyProfile[];
  customers: EnvelopeCustomer[];
  projects: EnvelopeProject[];
  project_workers: EnvelopeAssignment[];
  project_messages: EnvelopeProjectMessage[];
  /**
   * Immutable issued invoice snapshots, ordered by
   * `(cancellation_of NULLS FIRST, id)` so the importer's two-pass insert
   * sees originals before Stornos and can slice the list at the first
   * row with a non-null `cancellationOf`.
   */
  invoices: EnvelopeInvoice[];
  /**
   * Year-scoped gapless invoice-number counters. Restored alongside
   * `invoices` so next-number allocation continues from the imported
   * peak rather than restarting at 1.
   */
  invoice_sequence: EnvelopeInvoiceSequence[];
  /**
   * Attachments — every row with `status = 'ready'`; in an archive, those
   * with a file in it (data-model.md §5.8). The export emits
   * the field unconditionally (empty array when no ready rows exist);
   * the business-data import (`ImportService`) never inserts attachment
   * rows and ignores any `attachments` key on the envelope
   * (issue #163) — the field rides the takeout zip, not the
   * import envelope.
   */
  attachments: EnvelopeAttachment[];
}

/** An attachment an archive lacks, as the Daten view names it (data-model.md §5.18). */
export interface MissingFile {
  fileName: string;
  /** Number and title of its project. */
  project: string;
}

export interface ImportOptions {
  override: boolean;
  /**
   * Typed confirmation phrase from the caller. Required by the server when
   * `override` is true AND the target database is non-empty (AC-592);
   * ignored on the empty-target path. `null` indicates the
   * request body omitted the field entirely.
   */
  confirmationPhrase: string | null;
  /**
   * When `false`, the `import_restored` audit row is suppressed. Defaults
   * to `true` (a direct `ImportService` call writes the row). The server-side
   * import JOB sets this to `false` so it can write the single terminal
   * `data_import` audit row itself — at the end of Pass 2, after attachment
   * rows have been inserted — giving it sole audit ownership (AC-332).
   */
  writeAuditRow?: boolean;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * One envelope reference site whose `userId` is absent from the
 * envelope's `users`. `path` follows the same shape as `ValidationIssue.path`
 * (e.g. `customers[0].createdBy`, `project_workers[2].userId`).
 */
export interface MissingUserReference {
  path: string;
  userId: string;
}

/**
 * Payload of the `MISSING_USER_REFS` error: archive references to users
 * outside the archive's `users` (data-model.md §5.8). A failed import job
 * names them in its `errorDetail` (#887).
 */
export interface MissingUserRefsPayload {
  missingUserIds: string[];
  references: MissingUserReference[];
}

export interface ImportResult {
  schema_version: number;
  summary: {
    users: number;
    company_profile: number;
    customers: number;
    projects: number;
    project_workers: number;
    project_messages: number;
    invoices: number;
    invoice_sequence: number;
  };
  /**
   * `true` when the import wiped-and-replaced an existing `users` set
   * (override=true into a non-empty target). The wipe empties `sessions`,
   * so the operator's session token is gone before this response reaches
   * the client. The UI uses this flag to redirect to login cleanly rather
   * than hitting a 401 on the next call. `false` in every other code path
   * (empty-target inserts into empty tables; envelopes without users — once
   * another path produces one — would not wipe).
   */
  sessionInvalidated: boolean;
}
