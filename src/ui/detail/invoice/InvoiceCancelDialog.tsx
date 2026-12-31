/**
 * Storno confirmation dialog (ui/invoices.md §8.16.3 — `Stornorechnung
 * erstellen`).
 *
 * Standalone from the shared `ConfirmDialog` because the cancel flow
 * needs a free-text `Grund` input that the snapshot atom records on
 * `Invoice.cancellationReason`. The dialog enforces the reason as
 * required client-side (AC-707); the server accepts a cancel without
 * one.
 *
 * Mounted only while open, so a typed reason never reaches the next
 * invoice's Storno. The save is its own too: it can outlive the dialog.
 */

import { useCallback, useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Invoice } from '@/domain/invoice';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { useDialogA11y } from '@/ui/common/useDialogA11y';
import { useInvoiceStore } from '@/state/invoiceStore';
import styles from './InvoiceSection.module.css';

interface Props {
  invoice: Invoice;
  /** Runs even if the user has left the dialog by then. */
  onCancelled?: () => void;
  onClose: () => void;
}

const TITLE_ID = 'invoice-cancel-dialog-title';

export function InvoiceCancelDialog({ invoice, onCancelled, onClose }: Props) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const cancelInvoice = useInvoiceStore((s) => s.cancel);
  const { inFlight, run, whenIdle } = useInFlight();
  const dialogRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const { askFirst } = useUnsavedInput(reason, {
    saving: inFlight,
    // Going back to another invoice keeps the view, and this dialog, mounted.
    onDiscard: onClose,
  });
  const close = whenIdle(askFirst(onClose));

  const onOpenedFocus = useCallback(() => textareaRef.current?.focus(), []);

  useDialogA11y({ isOpen: true, dialogRef, onOpenedFocus, onEscape: close });

  const handleConfirm = async () => {
    const trimmed = reason.trim();
    if (!trimmed) {
      setError(STRINGS.invoices.cancelReasonRequired);
      return;
    }
    setError(null);
    const outcome = await run(
      async () => {
        const result = await cancelInvoice(invoice.id, invoice.projectId, trimmed);
        if (result.status === 'ok') onCancelled?.();
        return result;
      },
      (late) => ('errorMessage' in late ? late.errorMessage : null),
    );
    if (!outcome) return; // refused, or this dialog was left
    if ('errorMessage' in outcome) {
      setError(outcome.errorMessage);
      return;
    }
    onClose();
  };

  return (
    <div className={styles.cancelDialogOverlay} data-testid="invoice-cancel-overlay">
      <div
        ref={dialogRef}
        className={styles.cancelDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        data-testid="invoice-cancel-dialog"
      >
        <LockFieldset locked={inFlight}>
          <h2 id={TITLE_ID} className={styles.formTitle}>
            {STRINGS.invoices.cancelDialogTitle}
          </h2>
          <p className={styles.cancelDialogWarning}>
            {STRINGS.invoices.cancelDialogWarning}
            {invoice.type === 'final' && ` ${STRINGS.invoices.cancelDialogProjectWarning}`}
          </p>
          <label className={styles.formLabel} htmlFor="invoice-cancel-reason">
            {STRINGS.invoices.cancelReasonLabel}
          </label>
          <textarea
            id="invoice-cancel-reason"
            ref={textareaRef}
            className={styles.cancelReasonInput}
            placeholder={STRINGS.invoices.cancelReasonPlaceholder}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            data-testid="invoice-cancel-reason-input"
            required
          />
          {error && (
            <div className={styles.errorBanner} role="alert">
              {error}
            </div>
          )}
          <div className={styles.formActions}>
            <button type="button" className={styles.secondaryButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={() => void handleConfirm()}
              data-testid="invoice-cancel-confirm"
            >
              {STRINGS.invoices.cancelConfirm}
            </button>
          </div>
        </LockFieldset>
      </div>
    </div>
  );
}
