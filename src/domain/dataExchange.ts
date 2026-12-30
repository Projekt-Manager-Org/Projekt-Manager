/**
 * The format of `data.json`, the business data of an export (ADR-0018,
 * data-model.md §5.8).
 *
 * Canonical types shared between server and UI. Lives in the domain layer
 * so both halves can import it without violating the eslint.config.js
 * layer boundary (UI cannot import from src/server/**).
 */

import type { WorkflowState } from '@/config/stateConfig';
import type { ThemePreference } from '@/config/themeStorage';
import type { Address } from './types';
import type {
  InvoiceDeduction,
  InvoiceIssuerSnapshot,
  InvoiceLine,
  InvoiceProfile,
  InvoiceRecipientSnapshot,
  InvoiceSequenceKind,
  InvoiceStatus,
  InvoiceTotals,
  InvoiceType,
  TaxMode,
} from './invoice';

/** The envelope's format version. A load refuses any other: there is no migration between formats (ADR-0018). */
export const SCHEMA_VERSION = 8;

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
 * Crypto fields, opaque storage keys and ciphertext sizes are NOT carried
 * on the envelope: they mean nothing outside this deployment, and the
 * wrapped keys stay inside its confidentiality boundary (ADR-0024).
 */
export interface EnvelopeAttachment {
  id: string;
  projectId: string;
  status: 'ready';
  kind: 'photo' | 'video' | 'binary';
  label: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  createdBy: string | null;
}

/** A user, without the password hash (data-model.md §5.3, §5.8). */
export interface EnvelopeUser {
  id: string;
  username: string;
  displayName: string;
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
 * recipient, lines, deductions, totals, profile) is frozen on the row at issuance
 * (ADR-0026, data-model.md §5.15). Storno rows
 * carry a non-null `cancellationOf`. `renderedPdfBinaryDescriptorId`
 * references an attachment.
 */
export interface EnvelopeInvoice {
  id: string;
  projectId: string;
  status: InvoiceStatus;
  type: InvoiceType;
  number: string | null;
  issueDate: string | null;
  performanceDate: string | null;
  taxMode: TaxMode;
  profile: InvoiceProfile;
  issuer: InvoiceIssuerSnapshot;
  recipient: InvoiceRecipientSnapshot;
  lines: InvoiceLine[];
  deductions: InvoiceDeduction[];
  totals: InvoiceTotals;
  cancellationOf: string | null;
  cancellationReason: string | null;
  renderedPdfBinaryDescriptorId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

/** Year-scoped gapless invoice-number counter (data-model.md §5.16). One row per (year, kind). */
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
  /** Every user, inactive accounts included. */
  users: EnvelopeUser[];
  /** Always exactly one: the schema enforces a singleton. */
  company_profile: EnvelopeCompanyProfile[];
  customers: EnvelopeCustomer[];
  projects: EnvelopeProject[];
  project_workers: EnvelopeAssignment[];
  project_messages: EnvelopeProjectMessage[];
  /** Originals first, then Stornos. */
  invoices: EnvelopeInvoice[];
  invoice_sequence: EnvelopeInvoiceSequence[];
  /**
   * Every row with `status = 'ready'`; in an archive, those with a file in it
   * (data-model.md §5.8).
   */
  attachments: EnvelopeAttachment[];
}

/** An attachment an archive lacks, as the Daten view names it (data-model.md §5.18). */
export interface MissingFile {
  fileName: string;
  /** Number and title of its project. */
  project: string;
}
