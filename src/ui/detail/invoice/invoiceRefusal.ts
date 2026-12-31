/** A refused `Ausstellen` or `Verwerfen`, and the German names of what was missing. */

import { STRINGS } from '@/config/strings';

export interface InvoiceRefusal {
  invoiceId: string;
  /** The draft's, as the user clicked. */
  version: number;
  message?: string;
  /** By path: of the draft or, once it is complete, of the company profile. */
  missingFields?: string[];
}

const recipientField = (label: string) => `${label} (${STRINGS.invoices.formRecipientHeading})`;

/** A draft's own fields, by the path `invoiceMissingFields` names. */
const DRAFT_FIELD_LABELS: Partial<Record<string, string>> = {
  lines: STRINGS.invoices.formLinesHeading,
  performanceDate: STRINGS.invoices.formPerformanceDate,
  'recipient.name': recipientField(STRINGS.invoices.formRecipientName),
  'recipient.address.street': recipientField(STRINGS.invoices.formRecipientStreet),
  'recipient.address.zip': recipientField(STRINGS.invoices.formRecipientZip),
  'recipient.address.city': recipientField(STRINGS.invoices.formRecipientCity),
  'recipient.ustId': recipientField(STRINGS.invoices.formRecipientUstId),
};

/** The company profile's, by the path `companyProfileMissingFields` names. */
const PROFILE_FIELD_LABELS: Partial<Record<string, string>> = {
  companyName: STRINGS.companyProfile.companyName,
  'address.street': STRINGS.companyProfile.street,
  'address.zip': STRINGS.companyProfile.zip,
  'address.city': STRINGS.companyProfile.city,
  taxId: STRINGS.companyProfile.taxId,
  ustId: STRINGS.companyProfile.ustId,
};

/** The draft's missing fields by label; empty when something else was refused. */
export function missingDraftFields({ missingFields = [] }: InvoiceRefusal): string[] {
  return missingFields.flatMap((path) => DRAFT_FIELD_LABELS[path] ?? []);
}

/** The company profile's, which the server checks only on a complete draft. */
export function missingProfileFields(refusal: InvoiceRefusal): string[] {
  if (missingDraftFields(refusal).length > 0) return [];
  return (refusal.missingFields ?? []).map((path) => PROFILE_FIELD_LABELS[path] ?? path);
}
