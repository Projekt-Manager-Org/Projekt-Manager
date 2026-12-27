/**
 * Inline invoice-draft form (ui/invoices.md §8.16.2).
 *
 * Argumented C-SIZE exception (review/conventions-code.md §C-SIZE,
 * 200 LOC guideline): this file is ~540 LOC. It owns one cohesive
 * editing surface — recipient block, line-items table, tax mode,
 * performance date, totals preview, client-side validation, and
 * modal-dialog plumbing — all riding through a single PATCH per save.
 * Extracting `InvoiceLinesTable` is the obvious refinement and is
 * tracked separately; the rest of the form is one round-trip and one
 * state owner, so further splitting would split responsibility.
 *
 * Mounted from `InvoiceSection` when the user clicks `+ Neue Rechnung` on
 * a project in `rechnung_faellig`. The form opens with the recipient from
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
  type TaxMode,
} from '@/domain/invoice';
import { formatCurrencyDE } from '@/domain/dateFormat';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { useDialogA11y } from '@/ui/common/useDialogA11y';
import { useCompanyProfileStore } from '@/state/companyProfileStore';
import { useInvoiceStore } from '@/state/invoiceStore';
import { decimalInputValue, parseDecimalInput } from '@/ui/utils/decimalInput';
import { dateInputValue } from '../dateInputValue';
import { InvoiceLineNumberInput } from './InvoiceLineNumberInput';
import styles from './InvoiceSection.module.css';

const TITLE_ID = 'invoice-draft-form-title';

/**
 * Default VAT percentage pre-filled on every new line. 19 % is the
 * German standard rate (UStG §12 (1)); valid under every tax mode. The
 * select offers `taxRatesFor(taxMode)` (§5.15).
 */
const DEFAULT_TAX_RATE_PERCENT = '19';

interface Props {
  projectId: string;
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

interface LineDraft {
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

function recipientFromInvoice(inv: Invoice): RecipientDraft {
  return {
    name: inv.recipient.name,
    street: inv.recipient.address?.street ?? '',
    zip: inv.recipient.address?.zip ?? '',
    city: inv.recipient.address?.city ?? '',
    ustId: inv.recipient.ustId ?? '',
  };
}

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
  draft,
  defaultPerformanceDate,
  fallbackRecipient,
  onClose,
}: Props) {
  const createDraft = useInvoiceStore((s) => s.createDraft);
  const updateDraft = useInvoiceStore((s) => s.updateDraft);

  const [recipient, setRecipient] = useState<RecipientDraft>(
    draft ? recipientFromInvoice(draft) : fallbackRecipient,
  );
  const prefilledRecipient = useRef(recipient);
  const [lines, setLines] = useState<LineDraft[]>(draft ? linesFromInvoice(draft) : [emptyLine()]);
  // A new draft follows the company's default until the user picks a mode
  // (AC-683). While that default is not loaded, the form says so, shows no
  // totals, and the create leaves the mode to the server.
  const defaultTaxMode = useCompanyProfileStore((s) => s.data?.defaultTaxMode);
  const fetchProfile = useCompanyProfileStore((s) => s.fetch);
  const isNewDraft = draft === null;
  useEffect(() => {
    if (isNewDraft) void fetchProfile();
  }, [isNewDraft, fetchProfile]);
  const [chosenTaxMode, setTaxMode] = useState<TaxMode | undefined>(draft?.taxMode);
  const taxMode = chosenTaxMode ?? defaultTaxMode;
  const [performanceDate, setPerformanceDate] = useState<string>(
    dateInputValue(draft?.performanceDate ?? defaultPerformanceDate),
  );
  const { inFlight, run, whenIdle } = useInFlight();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Track the server-assigned id so consecutive saves PATCH the same row
  // rather than POSTing a fresh one, together with the edit's start
  // version — the draft version the form opened with (AC-379).
  // A background refresh never moves it; only this form's own save or the
  // refetch after a stale write does. `useRef` (not `useState`) because the
  // value is read inside `handleSave` and we don't need a re-render on
  // update; a setState here would have to be flushed before the next
  // `handleSave` call could see it.
  const savedDraftRef = useRef<{ id: string; version: number } | null>(
    draft ? { id: draft.id, version: draft.version } : null,
  );
  // Every create from this form instance carries the same id (AC-811).
  const createIdRef = useRef(crypto.randomUUID());

  // Modal accessibility: focus trap, body scroll lock, Escape-to-close.
  // Same hook the cancel dialog uses so the two surfaces match.
  const dialogRef = useRef<HTMLDivElement>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const { askFirst, rebase } = useUnsavedInput(
    [
      recipient,
      lines,
      // Picking the default in a new draft leaves the form as it opened.
      isNewDraft && chosenTaxMode === defaultTaxMode ? null : (chosenTaxMode ?? null),
      performanceDate,
    ],
    { saving: inFlight },
  );
  const close = whenIdle(askFirst(onClose));
  const onOpenedFocus = useCallback(() => firstFieldRef.current?.focus(), []);
  useDialogA11y({ isOpen: true, dialogRef, onOpenedFocus, onEscape: close });

  // Read-only totals preview, recomputed while typing (ui/invoices.md
  // §8.16.2). The server derives them on every write (AC-685) and
  // remains authoritative.
  // `null` while a typed value is no number (AC-822) or a total overflows a
  // double (the server rejects the latter), or while the tax mode is unknown.
  const previewTotals = useMemo(() => {
    const derived = toWireLines(lines)?.map(deriveInvoiceLine);
    if (!derived || !taxMode) return null;
    if (!derived.every((l) => Number.isFinite(l.lineTotal))) return null;
    const totals = computeInvoiceTotals(derived, taxMode);
    return invoiceTotalsAreFinite(totals) ? totals : null;
  }, [lines, taxMode]);

  const allowedRates = taxRatesFor(taxMode ?? 'standard');
  const rateInvalid = (line: { taxRate: string }) => !allowedRates.includes(Number(line.taxRate));
  // A line keeps a rate the mode does not allow until the user picks one.
  const rateOptions = (line: { taxRate: string }) => [
    ...(rateInvalid(line) ? [line.taxRate] : []),
    ...allowedRates.map(String),
  ];

  const handleSave = async () => {
    setErrorMessage(null);

    // A rate the mode does not allow (AC-686) and a quantity or price that
    // is no number (AC-822) carry their inline error. Focus the first one
    // so the error is in view.
    const wireLines = toWireLines(lines);
    if (wireLines === null || lines.some(rateInvalid)) {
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

    const saved = savedDraftRef.current;
    const outcome = await run(() =>
      saved
        ? updateDraft(saved.id, projectId, saved.version, {
            lines: wireLines,
            recipient: toWireRecipient(recipient),
            taxMode,
            performanceDate: wirePerformanceDate,
          })
        : createDraft(projectId, {
            id: createIdRef.current,
            lines: wireLines,
            recipient: changedRecipientFields(recipient, prefilledRecipient.current),
            taxMode,
            performanceDate: wirePerformanceDate,
          }),
    );
    if (!outcome) return; // refused: a save is already in flight

    if (outcome.status === 'ok') {
      // Capture the draft's id so if the user somehow re-opens
      // the same form instance the next save PATCHes; in the current UI
      // the form closes immediately on success, but the ref hand-off
      // is correct either way.
      if (outcome.invoice) {
        savedDraftRef.current = { id: outcome.invoice.id, version: outcome.invoice.version };
      }
      onClose();
      return;
    }
    if (outcome.status === 'idempotencyConflict') {
      // The store refreshed the invoices and shows the message (AC-762).
      onClose();
      return;
    }
    if (outcome.status === 'conflict' && outcome.invoice) {
      // Show the refetched draft; the user redoes the edit from there.
      const fresh = outcome.invoice;
      setRecipient(recipientFromInvoice(fresh));
      setLines(linesFromInvoice(fresh));
      setTaxMode(fresh.taxMode);
      setPerformanceDate(dateInputValue(fresh.performanceDate ?? defaultPerformanceDate));
      savedDraftRef.current = { id: fresh.id, version: fresh.version };
      rebase();
    }
    setErrorMessage(outcome.errorMessage);
  };

  const addLine = () => setLines((ls) => [...ls, emptyLine()]);
  const removeLine = (idx: number) =>
    setLines((ls) => (ls.length === 1 ? ls : ls.filter((_, i) => i !== idx)));
  const updateLine = (idx: number, patch: Partial<LineDraft>) =>
    setLines((ls) => ls.map((l, i) => (i === idx ? { ...l, ...patch } : l)));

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
              {draft ? STRINGS.invoices.editDraftTitle : STRINGS.invoices.newInvoice}
            </h2>

            <section className={styles.formSection}>
              <h3 className={styles.formSectionHeading}>{STRINGS.invoices.formRecipientHeading}</h3>
              <p className={styles.formHint}>{STRINGS.invoices.formRecipientFrozenHint}</p>
              <div className={styles.formGrid}>
                <div className={styles.formField}>
                  <label className={styles.formLabel} htmlFor="invoice-recipient-name">
                    {STRINGS.invoices.formRecipientName}
                  </label>
                  <input
                    ref={firstFieldRef}
                    id="invoice-recipient-name"
                    className={styles.formInput}
                    value={recipient.name}
                    onChange={(e) => setRecipient((r) => ({ ...r, name: e.target.value }))}
                    data-testid="invoice-recipient-name-input"
                  />
                </div>
                <div className={styles.formField}>
                  <label className={styles.formLabel} htmlFor="invoice-recipient-street">
                    {STRINGS.invoices.formRecipientStreet}
                  </label>
                  <input
                    id="invoice-recipient-street"
                    className={styles.formInput}
                    value={recipient.street}
                    onChange={(e) => setRecipient((r) => ({ ...r, street: e.target.value }))}
                  />
                </div>
                <div className={styles.formField}>
                  <label className={styles.formLabel} htmlFor="invoice-recipient-zip">
                    {STRINGS.invoices.formRecipientZip}
                  </label>
                  <input
                    id="invoice-recipient-zip"
                    className={styles.formInput}
                    value={recipient.zip}
                    onChange={(e) => setRecipient((r) => ({ ...r, zip: e.target.value }))}
                  />
                </div>
                <div className={styles.formField}>
                  <label className={styles.formLabel} htmlFor="invoice-recipient-city">
                    {STRINGS.invoices.formRecipientCity}
                  </label>
                  <input
                    id="invoice-recipient-city"
                    className={styles.formInput}
                    value={recipient.city}
                    onChange={(e) => setRecipient((r) => ({ ...r, city: e.target.value }))}
                  />
                </div>
                <div className={styles.formField}>
                  <label className={styles.formLabel} htmlFor="invoice-recipient-ustid">
                    {STRINGS.invoices.formRecipientUstId}
                  </label>
                  <input
                    id="invoice-recipient-ustid"
                    className={styles.formInput}
                    value={recipient.ustId}
                    onChange={(e) => setRecipient((r) => ({ ...r, ustId: e.target.value }))}
                    data-testid="invoice-recipient-ustid-input"
                  />
                </div>
              </div>
            </section>

            <section className={styles.formSection}>
              <h3 className={styles.formSectionHeading}>{STRINGS.invoices.formLinesHeading}</h3>
              <div className={styles.lineTableScroll}>
                <table className={styles.lineTable}>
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
                  onChange={(e) => setTaxMode(e.target.value as TaxMode)}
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
                  {STRINGS.invoices.formPerformanceDate}
                </label>
                <input
                  id="invoice-performance-date"
                  type="date"
                  className={styles.formInput}
                  value={performanceDate}
                  onChange={(e) => setPerformanceDate(e.target.value)}
                  data-testid="invoice-performance-date-input"
                />
              </div>
            </div>

            <section
              className={styles.totalsBlock}
              aria-labelledby="invoice-totals-heading"
              data-testid="invoice-totals-preview"
            >
              <h3 id="invoice-totals-heading" className={styles.formSectionHeading}>
                {STRINGS.invoices.totalsHeading}
              </h3>
              <dl className={styles.totalsList}>
                <div className={styles.totalsRow}>
                  <dt>{STRINGS.invoices.totalsNet}</dt>
                  <dd data-testid="invoice-totals-net">
                    {formatCurrencyDE(previewTotals?.netGrandTotal)}
                  </dd>
                </div>
                {(previewTotals?.perRate ?? []).map((band) => (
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
                    {formatCurrencyDE(previewTotals?.grossGrandTotal)}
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
