/**
 * German labels for the field keys of an audit payload, shown by
 * `Details anzeigen` (AC-186).
 *
 * The map is also the vocabulary of the write path: `mutate()` and the
 * export job accept only these keys, so a new payload key without a label
 * does not compile.
 *
 * [C] customer-configurable per architecture.md §12.2.
 */

import { STRINGS } from './strings.js';

/** An internal ID: recorded, but not shown (AC-186). */
const INTERNAL_ID = null;

export const AUDIT_FIELD_LABELS = {
  attachmentId: INTERNAL_ID,
  cancellationOf: INTERNAL_ID,
  customerId: INTERNAL_ID,
  projectId: INTERNAL_ID,
  renderedPdfBinaryDescriptorId: INTERNAL_ID,
  thumbVersionId: INTERNAL_ID,
  userId: INTERNAL_ID,
  versionId: INTERNAL_ID,

  // Shared by several entities
  address: STRINGS.exportOverview.address,
  displayName: STRINGS.ui.displayName,
  email: STRINGS.ui.email,
  name: STRINGS.ui.name,
  notes: STRINGS.ui.notes,
  number: STRINGS.ui.number,
  status: STRINGS.ui.status,
  ustId: STRINGS.companyProfile.ustId,

  // Project
  estimatedValue: STRINGS.ui.estimatedValue,
  plannedEnd: STRINGS.ui.dateEnd,
  plannedStart: STRINGS.ui.dateStart,
  siteAddress: STRINGS.projects.siteAddressLabel,
  statusChangedAt: 'Status seit',
  title: STRINGS.ui.title,

  // Customer
  phone: STRINGS.ui.phone,

  // User
  active: STRINGS.ui.active,
  roles: STRINGS.ui.roles,
  username: STRINGS.ui.username,

  // Attachment
  hiddenAt: 'Im Papierkorb seit',
  label: STRINGS.attachments.colLabel,
  mimeType: 'Dateityp',
  sizeBytes: 'Größe',

  // Invoice
  cancellationReason: STRINGS.invoices.detailLabelCancellationReason,
  deductions: STRINGS.invoices.deductionsHeading,
  issueDate: STRINGS.invoices.detailLabelIssueDate,
  issuer: STRINGS.invoices.detailHeadingIssuer,
  lines: STRINGS.invoices.detailHeadingLines,
  performanceDate: STRINGS.invoices.detailLabelPerformanceDate,
  profile: 'Rechnungsformat',
  recipient: STRINGS.invoices.detailHeadingRecipient,
  taxMode: STRINGS.invoices.detailLabelTaxMode,
  totals: STRINGS.invoices.detailHeadingTotals,
  type: STRINGS.invoices.detailLabelType,

  // Company profile, and an invoice's issuer
  accentColor: STRINGS.companyProfile.accentColor,
  companyName: STRINGS.companyProfile.companyName,
  defaultTaxMode: STRINGS.companyProfile.defaultTaxMode,
  footerText: STRINGS.companyProfile.footerText,
  iban: STRINGS.companyProfile.iban,
  taxId: STRINGS.companyProfile.taxId,

  // Export job
  bytesDone: 'Größe der Dateien',
  error: 'Fehler',
  filesDone: 'Dateien im Archiv',
  filesMissing: 'Fehlende Dateien',
  filesTotal: 'Dateien gesamt',
} as const satisfies Record<string, string | null>;

export type AuditFieldKey = keyof typeof AUDIT_FIELD_LABELS;

/** The fields one side of an audit payload carries. */
export type AuditFields = Partial<Record<AuditFieldKey, unknown>>;

/**
 * `T`, if every key has a label. Plain `AuditFields` is not enough for a
 * value a callback returns: TypeScript checks no excess keys there, and
 * accepts a `Record<string, unknown>`.
 */
export type LabelledFields<T> = T & { [K in Exclude<keyof T, AuditFieldKey>]: never };

/**
 * The label of a recorded key, or `null` for one not shown. An entry
 * recorded before its key was dropped from the code shows the raw key.
 */
export function labelForAuditField(key: string): string | null {
  return key in AUDIT_FIELD_LABELS ? AUDIT_FIELD_LABELS[key as AuditFieldKey] : key;
}
