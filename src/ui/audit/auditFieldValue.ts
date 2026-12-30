/** A recorded audit value as German text (AC-186). */

import {
  labelForAuditField,
  type AuditFieldKey,
  type LabelledFields,
} from '@/config/auditFieldLabels';
import { STRINGS } from '@/config/strings';
import { ATTACHMENT_LABELS, type AttachmentMime } from '@/domain/attachments';
import {
  formatCalendarDateDE,
  formatCurrencyDE,
  formatDateDE,
  formatDateTimeDE,
} from '@/domain/dateFormat';
import { formatBytes } from '@/domain/formatBytes';
import {
  labelForTaxMode,
  UNIT_PRICE_MAX_DECIMALS,
  type InvoiceDeduction,
  type InvoiceIssuerSnapshot,
  type InvoiceLine,
  type InvoiceProfile,
  type InvoiceRecipientSnapshot,
  type InvoiceStatus,
  type InvoiceTotals,
  type InvoiceType,
  type TaxMode,
} from '@/domain/invoice';
import type { Address } from '@/domain/types';
import { decimalInputValue } from '@/ui/utils/decimalInput';

export const NO_VALUE = '—';

const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: STRINGS.invoices.statusDraft,
  issued: STRINGS.invoices.statusIssued,
  cancelled: STRINGS.invoices.statusCancelled,
};

const PROFILE_LABELS: Record<InvoiceProfile, string> = {
  'zugferd-en16931': 'ZUGFeRD (EN 16931)',
};

const FILE_TYPES: Record<AttachmentMime, string> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/webp': 'WebP',
  'video/mp4': 'MP4',
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
};

/** Projects and invoices share the key; their codes do not overlap. */
const STATUS_LABELS: Record<string, string> = { ...STRINGS.states, ...INVOICE_STATUS_LABELS };

const ATTACHMENT_LABEL_NAMES = new Map<string, string>(
  ATTACHMENT_LABELS.map(({ value, label }) => [value, label]),
);

function taxMode(mode: TaxMode): string {
  return labelForTaxMode(mode, {
    standard: STRINGS.companyProfile.taxModeStandard,
    reverseCharge: STRINGS.companyProfile.taxModeReverseCharge,
  });
}

function address({ street, zip, city }: Address): string {
  // A new deployment's company profile holds an address of empty strings.
  return street || zip || city ? `${street}, ${zip} ${city}` : '';
}

function invoiceLine(line: InvoiceLine): string {
  const quantity = `${decimalInputValue(line.quantity)} ${line.unit}`.trim();
  const unitPrice = formatCurrencyDE(line.unitPrice, UNIT_PRICE_MAX_DECIMALS);
  const total = formatCurrencyDE(line.lineTotal);
  const tax = STRINGS.invoices.totalsTaxAt(line.taxRate);
  return `${line.description}: ${quantity} × ${unitPrice} = ${total}, ${tax}`;
}

function invoiceDeduction({ number, issueDate, cancelled, received }: InvoiceDeduction): string {
  const abschlag = [
    number,
    formatCalendarDateDE(issueDate),
    ...(cancelled ? [STRINGS.invoices.statusCancelled] : []),
  ].join(', ');
  return `${abschlag}: ${STRINGS.invoices.formReceived} ${formatCurrencyDE(received)}`;
}

function invoiceTotals(totals: InvoiceTotals): string {
  return [
    `${STRINGS.invoices.totalsNet}: ${formatCurrencyDE(totals.netGrandTotal)}`,
    ...totals.perRate.map(
      (r) => `${STRINGS.invoices.totalsTaxAt(r.taxRate)}: ${formatCurrencyDE(r.taxAmount)}`,
    ),
    `${STRINGS.invoices.totalsGross}: ${formatCurrencyDE(totals.grossGrandTotal)}`,
  ].join('\n');
}

/** One line per field of a nested record. */
function fields<T extends object>(record: LabelledFields<T>): string {
  return Object.entries(record)
    .map(([key, value]) => `${labelForAuditField(key)}: ${formatAuditValue(key, value)}`)
    .join('\n');
}

/** Keys whose recorded value is not already text a user can read. */
const FORMATTERS: Partial<Record<AuditFieldKey, (value: never) => string>> = {
  active: (value: boolean) => (value ? STRINGS.audit.yes : STRINGS.audit.no),
  address,
  bytesDone: formatBytes,
  deductions: (value: InvoiceDeduction[]) => value.map(invoiceDeduction).join('\n'),
  defaultTaxMode: taxMode,
  estimatedValue: (value: string) => formatCurrencyDE(Number(value)),
  hiddenAt: formatDateTimeDE,
  // A calendar date is recorded as an instant.
  issueDate: formatDateDE,
  issuer: (value: InvoiceIssuerSnapshot) => fields(value),
  label: (value: string) => ATTACHMENT_LABEL_NAMES.get(value) ?? value,
  lines: (value: InvoiceLine[]) => value.map(invoiceLine).join('\n'),
  mimeType: (value: AttachmentMime) => FILE_TYPES[value],
  performanceDate: formatDateDE,
  plannedEnd: formatDateDE,
  plannedStart: formatDateDE,
  profile: (value: InvoiceProfile) => PROFILE_LABELS[value],
  recipient: (value: InvoiceRecipientSnapshot) => fields(value),
  roles: (value: string[]) => value.map((role) => STRINGS.roles[role] ?? role).join(', '),
  siteAddress: address,
  sizeBytes: formatBytes,
  status: (value: string) => STATUS_LABELS[value] ?? value,
  statusChangedAt: formatDateTimeDE,
  taxMode,
  totals: invoiceTotals,
  type: (value: InvoiceType) => STRINGS.invoices.typeNames[value],
};

export function formatAuditValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return NO_VALUE;
  const format = FORMATTERS[key as AuditFieldKey];
  if (format) return format(value as never) || NO_VALUE;
  return (typeof value === 'object' ? JSON.stringify(value) : String(value)) || NO_VALUE;
}
