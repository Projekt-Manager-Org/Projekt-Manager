/**
 * Inline invoice-draft form (ui/invoices.md §8.16.2).
 *
 * Argumented C-SIZE exception (review/conventions-code.md §C-SIZE,
 * 200 LOC guideline): this file is ~680 LOC. It owns one cohesive
 * editing surface — recipient block, line-items table, tax mode,
 * performance date, received amounts, totals preview, client-side
 * validation, and modal-dialog plumbing — all riding through a single PATCH per save.
 * Extracting `InvoiceLinesTable` is the obvious refinement and is
 * tracked separately; the rest of the form is one round-trip and one
 * state owner, so further splitting would split responsibility.
 *
 * Mounted from `InvoiceSection` when the user creates an invoice of the
 * `type` its project can issue. The form opens with the recipient from
 * `project.customer`, editable. `createDraft` on the first save sends only
 * the fields the user changed, so the server fills the rest from the
 * current customer; `updateDraft` on every later save sends them all.
 *
 * Editing an existing draft: the form mounts with that draft's id and
 * skips the create step.
 *
 * Line totals are computed client-side as a UX preview only, by the
 * same domain function the server uses: the wire lines carry no
 * `lineTotal` — the server derives it and the totals block on every
 * write (AC-685).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import {
  TAX_MODES,
  computeInvoiceTotals,
  deriveInvoiceLine,
  invoiceTotalsAreFinite,
  labelForTaxMode,
  taxRatesFor,
  type Invoice,
  type InvoiceLineInput,
  type InvoiceRecipientSnapshot,
  type InvoiceType,
  type TaxMode,
} from '@/domain/invoice';
import { formatCalendarDateDE, formatCurrencyDE } from '@/domain/dateFormat';
import { useFormValues } from '@/hooks/useFormValues';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { StoredHint } from '@/ui/common/StoredHint';
import { useDialogA11y } from '@/ui/common/useDialogA11y';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
import { useInvoiceStore } from '@/state/invoiceStore';
import { decimalInputValue, parseDecimalInput } from '@/ui/utils/decimalInput';
import { dateInputValue } from '../dateInputValue';
import {
  deductionField,
  deductionFields,
  deductionsIn,
  derivedDeductions,
  toWireDeductions,
  type DeductionFields,
} from './deductionDrafts';
import { InvoiceDeductionRows } from './InvoiceDeductionRows';
import { InvoiceDeductions } from './InvoiceDeductions';
import { InvoiceLineNumberInput } from './InvoiceLineNumberInput';
import { StoredInvoiceLines } from './StoredInvoiceLines';
import styles from './InvoiceSection.module.css';

const TITLE_ID = 'invoice-draft-form-title';
const STORED_LINES_ID = 'invoice-stored-lines';
const EXPECTED_DATE_HINT_ID = 'invoice-expected-date-hint';
const NO_INVOICES: Invoice[] = [];

/**
 * Default VAT percentage pre-filled on every new line. 19 % is the
 * German standard rate (UStG §12 (1)); valid under every tax mode. The
 * select offers `taxRatesFor(taxMode)` (§5.15).
 */
const DEFAULT_TAX_RATE_PERCENT = '19';

interface Props {
  projectId: string;
  /** The draft's type, or the one to create. */
  type: InvoiceType;
  /**
   * Existing draft to edit. `null` means we are creating a fresh draft —
   * on first save the store dispatches `createDraft` to mint it server-
   * side; the response carries the server-allocated id which subsequent
   * saves use to PATCH.
   */
  draft: Invoice | null;
  /** Project planned-end ISO date — pre-fills the performance date input. */
  defaultPerformanceDate: string | null;
  /** Customer snapshot for the recipient block when no draft is loaded yet. */
  fallbackRecipient: { name: string; street: string; zip: string; city: string; ustId: string };
  onClose: () => void;
}

export interface LineDraft {
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  taxRate: string;
}

interface RecipientDraft {
  name: string;
  street: string;
  zip: string;
  city: string;
  ustId: string;
}

function emptyLine(): LineDraft {
  return {
    description: '',
    quantity: '1',
    unit: '',
    unitPrice: '',
    taxRate: DEFAULT_TAX_RATE_PERCENT,
  };
}

function linesFromInvoice(inv: Invoice): LineDraft[] {
  if (inv.lines.length === 0) return [emptyLine()];
  return inv.lines.map((l) => ({
    description: l.description,
    quantity: decimalInputValue(l.quantity),
    unit: l.unit,
    unitPrice: decimalInputValue(l.unitPrice),
    taxRate: String(l.taxRate),
  }));
}

/** What the user can change; the lines count as one field (AC-379). */
interface FormValues extends RecipientDraft, DeductionFields {
  lines: LineDraft[];
  /** `undefined` in a new draft until the user picks one. */
  taxMode: TaxMode | undefined;
  performanceDate: string;
}

function valuesFromInvoice(inv: Invoice, defaultPerformanceDate: string | null): FormValues {
  return {
    name: inv.recipient.name,
    street: inv.recipient.address?.street ?? '',
    zip: inv.recipient.address?.zip ?? '',
    city: inv.recipient.address?.city ?? '',
    ustId: inv.recipient.ustId ?? '',
    lines: linesFromInvoice(inv),
    taxMode: inv.taxMode,
    performanceDate: dateInputValue(inv.performanceDate ?? defaultPerformanceDate),
  };
}

const RECIPIENT_FIELDS: { key: keyof RecipientDraft; id: string; label: string }[] = [
  { key: 'name', id: 'invoice-recipient-name', label: STRINGS.invoices.formRecipientName },
  { key: 'street', id: 'invoice-recipient-street', label: STRINGS.invoices.formRecipientStreet },
  { key: 'zip', id: 'invoice-recipient-zip', label: STRINGS.invoices.formRecipientZip },
  { key: 'city', id: 'invoice-recipient-city', label: STRINGS.invoices.formRecipientCity },
  { key: 'ustId', id: 'invoice-recipient-ustid', label: STRINGS.invoices.formRecipientUstId },
];

/**
 * A typed quantity or unit price; `null` is no number (AC-822). Empty counts as
 * 0, which the server refuses as a quantity (AC-686).
 */
function parseLineNumber(text: string): number | null {
  return text.trim() === '' ? 0 : parseDecimalInput(text);
}

/** `null` while a line holds a quantity or unit price that is no number. */
function toWireLines(lines: LineDraft[]): InvoiceLineInput[] | null {
  const wire: InvoiceLineInput[] = [];
  for (const l of lines) {
    const description = l.description.trim();
    const quantity = parseLineNumber(l.quantity);
    const unitPrice = parseLineNumber(l.unitPrice);
    if (quantity === null || unitPrice === null) return null;
    if (description.length === 0 && unitPrice === 0) continue;
    wire.push({
      description,
      quantity,
      unit: l.unit.trim(),
      unitPrice,
      taxRate: Number(l.taxRate),
    });
  }
  return wire;
}

function toWireRecipient(r: RecipientDraft): InvoiceRecipientSnapshot {
  const street = r.street.trim();
  const zip = r.zip.trim();
  const city = r.city.trim();
  const hasAddress = street.length > 0 || zip.length > 0 || city.length > 0;
  return {
    name: r.name.trim(),
    address: hasAddress ? { street, zip, city } : null,
    ustId: r.ustId.trim() || null,
  };
}

/** The recipient fields that differ from the pre-fill; the address is one field. */
function changedRecipientFields(
  current: RecipientDraft,
  prefilled: RecipientDraft,
): Partial<InvoiceRecipientSnapshot> {
  const now = toWireRecipient(current);
  const before = toWireRecipient(prefilled);
  return {
    ...(now.name !== before.name && { name: now.name }),
    ...(JSON.stringify(now.address) !== JSON.stringify(before.address) && { address: now.address }),
    ...(now.ustId !== before.ustId && { ustId: now.ustId }),
  };
}

export function InvoiceDraftForm({
  projectId,
  type,
  draft,
  defaultPerformanceDate,
  fallbackRecipient,
  onClose,
}: Props) {
  const createDraft = useInvoiceStore((s) => s.createDraft);
  const updateDraft = useInvoiceStore((s) => s.updateDraft);

  // The draft as the form opened, whose version the save sends (AC-379).
  // A background refresh never moves it; only the refetch after a stale
  // write does.
  const [loaded, setLoaded] = useState(draft);
  // Read when the form opens and after a stale write only, as `useFormValues`
  // does: the save sends what the user was shown (AC-942).
  const projectInvoices = useInvoiceStore((s) => s.byProject[projectId]) ?? NO_INVOICES;
  const deductionsNow =
    type === 'final' ? deductionFields(projectInvoices, loaded?.deductions ?? []) : {};
  const { values, stored, setValue, storedInstead, storedHint } = useFormValues<FormValues>(
    loaded
      ? {
          // A date removed meanwhile is not filled in again, nor is an expected
          // one that was left empty.
          ...valuesFromInvoice(
            loaded,
            draft?.performanceDate || type === 'abschlag' ? null : defaultPerformanceDate,
          ),
          ...deductionsNow,
        }
      : {
          ...fallbackRecipient,
          lines: [emptyLine()],
          taxMode: undefined,
          performanceDate: dateInputValue(defaultPerformanceDate),
          ...deductionsNow,
        },
    loaded?.version ?? null,
  );
  const { lines, performanceDate } = values;
  const deductions = useMemo(() => deductionsIn(values), [values]);
  // A new draft follows the company's default until the user picks a mode
  // (AC-683). While that default is not loaded, the form says so, shows no
  // totals, and the create leaves the mode to the server.
  const defaultTaxMode = useCompanyProfileStore((s) => s.data?.defaultTaxMode);
  const fetchProfile = useCompanyProfileStore((s) => s.fetch);
  const isNewDraft = draft === null;
  useEffect(() => {
    if (isNewDraft) void fetchProfile();
  }, [isNewDraft, fetchProfile]);
  const taxMode = values.taxMode ?? defaultTaxMode;
  const { inFlight, run, whenIdle } = useInFlight();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Every create from this form instance carries the same id (AC-811).
  const createIdRef = useRef(crypto.randomUUID());

  // Modal accessibility: focus trap, body scroll lock, Escape-to-close.
  // Same hook the cancel dialog uses so the two surfaces match.
  const dialogRef = useRef<HTMLDivElement>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const { askFirst } = useUnsavedInput(
    // Picking the default in a new draft leaves the form as it opened.
    isNewDraft && values.taxMode === defaultTaxMode ? { ...values, taxMode: undefined } : values,
    { stored, saving: inFlight },
  );
  const close = whenIdle(askFirst(onClose));
  const onOpenedFocus = useCallback(() => firstFieldRef.current?.focus(), []);
  useDialogA11y({ isOpen: true, dialogRef, onOpenedFocus, onEscape: close });

  // Read-only totals preview, recomputed while typing (ui/invoices.md
  // §8.16.2). The server derives them on every write (AC-685) and
  // remains authoritative.
  // `null` while a typed value is no number (AC-822), a received amount is
  // invalid (AC-936) or a total overflows a double (the server rejects the
  // latter), or while the tax mode is unknown.
  const preview = useMemo(() => {
    const derived = toWireLines(lines)?.map(deriveInvoiceLine);
    const deducted = derivedDeductions(deductions);
    if (!derived || !deducted || !taxMode) return null;
    if (!derived.every((l) => Number.isFinite(l.lineTotal))) return null;
    const totals = computeInvoiceTotals(derived, taxMode, deducted);
    return invoiceTotalsAreFinite(totals) ? { lines: derived, deductions: deducted, totals } : null;
  }, [lines, taxMode, deductions]);

  const allowedRates = taxRatesFor(taxMode ?? 'standard');
  const rateInvalid = (line: { taxRate: string }) => !allowedRates.includes(Number(line.taxRate));
  // A line keeps a rate the mode does not allow until the user picks one.
  const rateOptions = (line: { taxRate: string }) => [
    ...(rateInvalid(line) ? [line.taxRate] : []),
    ...allowedRates.map(String),
  ];

  const handleSave = async () => {
    setErrorMessage(null);

    // A rate the mode does not allow (AC-686), a quantity or price that is no
    // number (AC-822) and an invalid received amount (AC-936) carry their
    // inline error. Focus the first one so the error is in view.
    const wireLines = toWireLines(lines);
    const wireDeductions = toWireDeductions(deductions);
    if (wireLines === null || wireDeductions === null || lines.some(rateInvalid)) {
      dialogRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }

    const wirePerformanceDate = performanceDate ? performanceDate : null;

    // Client-side aggregate validation: block the submit if no line
    // carries both a description and a non-zero unit price (ui/invoices.md §8.16.2).
    // The server accepts such a draft; this is a form rule. The server
    // remains authoritative on field-level validation (AC-686).
    const hasUsableLine = wireLines.some((l) => l.description.length > 0 && l.unitPrice !== 0);
    if (!hasUsableLine) {
      setErrorMessage(STRINGS.invoices.formEmptyLinesError);
      return;
    }

    const outcome = await run(
      () =>
        loaded
          ? updateDraft(loaded.id, projectId, loaded.version, {
              lines: wireLines,
              deductions: wireDeductions,
              recipient: toWireRecipient(values),
              taxMode,
              performanceDate: wirePerformanceDate,
            })
          : createDraft(projectId, {
              id: createIdRef.current,
              type,
              lines: wireLines,
              deductions: wireDeductions,
              recipient: changedRecipientFields(values, stored),
              taxMode,
              performanceDate: wirePerformanceDate,
            }),
      (late) => ('errorMessage' in late ? late.errorMessage : null),
    );
    if (!outcome) return; // refused, or this form was left

    // After an idempotency conflict the store has refreshed the invoices and
    // shows the message (AC-762).
    if (outcome.status === 'ok' || outcome.status === 'idempotencyConflict') {
      onClose();
      return;
    }
    if (outcome.status === 'conflict' && outcome.invoice) {
      setLoaded(outcome.invoice);
      setErrorMessage(STRINGS.errors.changedMeanwhile);
      return;
    }
    setErrorMessage(outcome.errorMessage);
  };

  const addLine = () => setValue('lines', [...lines, emptyLine()]);
  const removeLine = (idx: number) =>
    setValue(
      'lines',
      lines.filter((_, i) => i !== idx),
    );
  const updateLine = (idx: number, patch: Partial<LineDraft>) =>
    setValue(
      'lines',
      lines.map((l, i) => (i === idx ? { ...l, ...patch } : l)),
    );

  const storedLines = storedInstead('lines');
  const storedDate = storedHint('performanceDate');

  return (
    <div className={styles.formOverlay} data-testid="invoice-form-overlay">
      <div
        ref={dialogRef}
        className={styles.formPanel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
      >
        <form
          data-testid="invoice-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          <LockFieldset locked={inFlight}>
            <h2 id={TITLE_ID} className={styles.formTitle}>
              {STRINGS.invoices[draft ? 'editDraftTitle' : 'newDraft'][type]}
            </h2>

            <section className={styles.formSection}>
              <h3 className={styles.formSectionHeading}>{STRINGS.invoices.formRecipientHeading}</h3>
              <p className={styles.formHint}>{STRINGS.invoices.formRecipientFrozenHint}</p>
              <div className={styles.formGrid}>
                {RECIPIENT_FIELDS.map(({ key, id, label }) => {
                  const hint = storedHint(key);
                  return (
                    <div className={styles.formField} key={key}>
                      <label className={styles.formLabel} htmlFor={id}>
                        {label}
                      </label>
                      <input
                        ref={key === 'name' ? firstFieldRef : undefined}
                        id={id}
                        className={styles.formInput}
                        value={values[key]}
                        onChange={(e) => setValue(key, e.target.value)}
                        aria-describedby={hint?.id}
                        data-testid={`${id}-input`}
                      />
                      <StoredHint hint={hint} />
                    </div>
                  );
                })}
              </div>
            </section>

            <section className={styles.formSection}>
              <h3 className={styles.formSectionHeading}>{STRINGS.invoices.formLinesHeading}</h3>
              <div className={styles.lineTableScroll}>
                <table
                  className={styles.lineTable}
                  aria-describedby={storedLines ? STORED_LINES_ID : undefined}
                >
                  <thead>
                    <tr>
                      <th>{STRINGS.invoices.formLineDescription}</th>
                      <th>{STRINGS.invoices.formLineQuantity}</th>
                      <th>{STRINGS.invoices.formLineUnit}</th>
                      <th>{STRINGS.invoices.formLineUnitPrice}</th>
                      <th>{STRINGS.invoices.formLineTaxRate}</th>
                      <th className={styles.lineActions} aria-hidden="true"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, idx) => {
                      // Row 0 carries the un-suffixed testids the E2E pins
                      // (`invoice-line-description-input`, etc.); subsequent
                      // rows carry the `-${idx}` suffix.
                      const suffix = idx === 0 ? '' : `-${idx}`;
                      return (
                        <tr key={idx}>
                          <td>
                            <input
                              className={styles.formInput}
                              value={line.description}
                              onChange={(e) => updateLine(idx, { description: e.target.value })}
                              aria-label={STRINGS.invoices.formLineDescription}
                              data-testid={`invoice-line-description-input${suffix}`}
                            />
                          </td>
                          <td>
                            <InvoiceLineNumberInput
                              value={line.quantity}
                              invalid={parseLineNumber(line.quantity) === null}
                              onChange={(quantity) => updateLine(idx, { quantity })}
                              label={STRINGS.invoices.formLineQuantity}
                              testId={`invoice-line-quantity-input${suffix}`}
                            />
                          </td>
                          <td>
                            <input
                              className={styles.formInput}
                              value={line.unit}
                              onChange={(e) => updateLine(idx, { unit: e.target.value })}
                              aria-label={STRINGS.invoices.formLineUnit}
                              data-testid={`invoice-line-unit-input${suffix}`}
                            />
                          </td>
                          <td>
                            <InvoiceLineNumberInput
                              value={line.unitPrice}
                              invalid={parseLineNumber(line.unitPrice) === null}
                              onChange={(unitPrice) => updateLine(idx, { unitPrice })}
                              label={STRINGS.invoices.formLineUnitPrice}
                              testId={`invoice-line-unit-price-input${suffix}`}
                            />
                          </td>
                          <td>
                            <select
                              className={styles.formSelect}
                              value={line.taxRate}
                              onChange={(e) => updateLine(idx, { taxRate: e.target.value })}
                              aria-label={STRINGS.invoices.formLineTaxRate}
                              aria-invalid={rateInvalid(line) || undefined}
                              aria-describedby={
                                rateInvalid(line) ? `invoice-line-tax-rate-error-${idx}` : undefined
                              }
                              data-testid={`invoice-line-tax-rate-select${suffix}`}
                            >
                              {rateOptions(line).map((rate) => (
                                <option key={rate} value={rate}>
                                  {rate}
                                </option>
                              ))}
                            </select>
                            {rateInvalid(line) && (
                              <div
                                id={`invoice-line-tax-rate-error-${idx}`}
                                className={styles.fieldError}
                                data-testid={`invoice-line-tax-rate-error${suffix}`}
                              >
                                {STRINGS.invoices.formTaxRateInvalid}
                              </div>
                            )}
                          </td>
                          <td className={styles.lineActions}>
                            <button
                              type="button"
                              className={styles.lineRemoveButton}
                              onClick={() => removeLine(idx)}
                              disabled={lines.length === 1}
                              aria-label={STRINGS.invoices.formRemoveLine}
                              title={STRINGS.invoices.formRemoveLine}
                            >
                              {'×'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {storedLines && <StoredInvoiceLines id={STORED_LINES_ID} lines={storedLines} />}
              <button type="button" className={styles.addLineButton} onClick={addLine}>
                {STRINGS.invoices.formAddLine}
              </button>
            </section>

            <div className={styles.formGrid}>
              <div className={styles.formField}>
                <label className={styles.formLabel} htmlFor="invoice-tax-mode">
                  {STRINGS.invoices.formTaxMode}
                </label>
                <select
                  id="invoice-tax-mode"
                  className={styles.formSelect}
                  value={taxMode ?? ''}
                  onChange={(e) => setValue('taxMode', e.target.value as TaxMode)}
                  data-testid="invoice-tax-mode-select"
                >
                  {!taxMode && <option value="">{STRINGS.companyProfile.defaultTaxMode}</option>}
                  {TAX_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {labelForTaxMode(mode, {
                        standard: STRINGS.companyProfile.taxModeStandard,
                        reverseCharge: STRINGS.companyProfile.taxModeReverseCharge,
                      })}
                    </option>
                  ))}
                </select>
              </div>
              <div className={styles.formField}>
                <label className={styles.formLabel} htmlFor="invoice-performance-date">
                  {type === 'abschlag'
                    ? STRINGS.invoices.expectedPerformanceDate
                    : STRINGS.invoices.formPerformanceDate}
                </label>
                <input
                  id="invoice-performance-date"
                  type="date"
                  className={styles.formInput}
                  value={performanceDate}
                  onChange={(e) => setValue('performanceDate', e.target.value)}
                  aria-describedby={
                    [type === 'abschlag' && EXPECTED_DATE_HINT_ID, storedDate?.id]
                      .filter(Boolean)
                      .join(' ') || undefined
                  }
                  data-testid="invoice-performance-date-input"
                />
                {type === 'abschlag' && (
                  <span id={EXPECTED_DATE_HINT_ID} className={styles.formHint}>
                    {STRINGS.invoices.formExpectedDateHint}
                  </span>
                )}
                <StoredHint
                  hint={
                    storedDate && {
                      ...storedDate,
                      text: storedDate.text && formatCalendarDateDE(storedDate.text),
                    }
                  }
                />
              </div>
            </div>

            <InvoiceDeductions
              deductions={deductions}
              storedInstead={(deduction) => storedInstead(deductionField(deduction))?.received}
              onChange={(next) => setValue(deductionField(next), next)}
            />

            <section
              className={styles.totalsBlock}
              aria-labelledby="invoice-totals-heading"
              data-testid="invoice-totals-preview"
            >
              <h3 id="invoice-totals-heading" className={styles.formSectionHeading}>
                {STRINGS.invoices.totalsHeading}
              </h3>
              <dl className={styles.totalsList}>
                {preview && (
                  <InvoiceDeductionRows
                    lines={preview.lines}
                    deductions={preview.deductions}
                    rowClassName={styles.totalsRow}
                  />
                )}
                <div className={styles.totalsRow}>
                  <dt>{STRINGS.invoices.totalsNet}</dt>
                  <dd data-testid="invoice-totals-net">
                    {formatCurrencyDE(preview?.totals.netGrandTotal)}
                  </dd>
                </div>
                {(preview?.totals.perRate ?? []).map((band) => (
                  <div className={styles.totalsRow} key={band.taxRate}>
                    <dt>{STRINGS.invoices.totalsTaxAt(band.taxRate)}</dt>
                    <dd data-testid={`invoice-totals-tax-${band.taxRate}`}>
                      {formatCurrencyDE(band.taxAmount)}
                    </dd>
                  </div>
                ))}
                <div className={`${styles.totalsRow} ${styles.totalsGrossRow}`}>
                  <dt>{STRINGS.invoices.totalsGross}</dt>
                  <dd data-testid="invoice-totals-gross">
                    {formatCurrencyDE(preview?.totals.grossGrandTotal)}
                  </dd>
                </div>
              </dl>
            </section>

            {errorMessage && (
              <div className={styles.errorBanner} role="alert" data-testid="invoice-form-error">
                {errorMessage}
              </div>
            )}

            <div className={styles.formActions}>
              <button type="button" className={styles.secondaryButton} onClick={close}>
                {STRINGS.ui.cancel}
              </button>
              <button
                type="submit"
                className={styles.primaryButton}
                data-testid="invoice-form-save"
              >
                {STRINGS.invoices.saveAction}
              </button>
            </div>
          </LockFieldset>
        </form>
      </div>
    </div>
  );
}
