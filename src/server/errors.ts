/**
 * Application error types with machine-readable codes
 * and German human-readable messages.
 *
 * Never leaks internal details (stack traces, DB field names, etc.).
 */

import { STRINGS } from '../config/strings.js';
import type { InvoiceType } from '../domain/invoice.js';

/**
 * Every machine-readable error code the server raises — the single form
 * of the set. An array rather than a bare union, with `ErrorCode` derived
 * from it below: a union has no runtime form, so nothing could read it or
 * publish it into docs/api/README.md.
 *
 * docs/api/README.md's `CHECKED:error-codes` block mirrors this array and is
 * pinned to it by `__tests__/error-codes.test.ts` — edit both together.
 *
 * Declaration order is publication order. Grouped by domain, so the
 * published catalogue reads as a catalogue and not as an alphabet.
 */
export const ERROR_CODES = [
  'INVALID_CREDENTIALS',
  'UNAUTHENTICATED',
  'SESSION_EXPIRED',
  'NOT_PERMITTED',
  'VALIDATION_ERROR',
  'CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'VERSION_CONFLICT',
  'NOT_FOUND',
  'ROUTE_NOT_FOUND',
  'GONE',
  'RATE_LIMITED',
  // Full-account takeout jobs (ADR-0018).
  'EXPORT_JOB_ACTIVE',
  'EXPORT_JOB_NOT_READY',
  'BULK_LIMIT_EXCEEDED',
  'DEK_UNWRAP_FAILED',
  // Invoice + company-profile domain (ADR-0026, api.md §14.4).
  'INVOICE_FROZEN',
  'INVOICE_PROJECT_STATE',
  'INVOICE_NOT_ISSUED',
  'INVOICE_ALREADY_CANCELLED',
  'DRAFT_NOT_EXPORTABLE',
  'EXPORT_TOO_LARGE',
  'COMPANY_PROFILE_REQUIRED',
  'CUSTOMER_HAS_INVOICES',
  'PROJECT_HAS_INVOICES',
  'USER_HAS_INVOICES',
  'SERVER_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface AppErrorResponse {
  code: ErrorCode;
  message: string;
  /** Optional machine-readable detail (e.g. ajv validation errors). */
  details?: unknown;
}

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    public readonly userMessage: string,
    public readonly statusCode: number,
    public readonly details?: unknown,
  ) {
    super(userMessage);
    this.name = 'AppError';
  }

  toResponse(): AppErrorResponse {
    const response: AppErrorResponse = {
      code: this.code,
      message: this.userMessage,
    };
    if (this.details !== undefined) {
      response.details = this.details;
    }
    return response;
  }
}

// ---------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------

export function invalidCredentials(): AppError {
  return new AppError('INVALID_CREDENTIALS', STRINGS.auth.loginFailed, 401);
}

export function unauthenticated(): AppError {
  return new AppError('UNAUTHENTICATED', STRINGS.auth.unauthenticated, 401);
}

export function sessionExpired(): AppError {
  return new AppError('SESSION_EXPIRED', STRINGS.auth.sessionExpired, 401);
}

export function notPermitted(): AppError {
  return new AppError('NOT_PERMITTED', STRINGS.auth.notPermitted, 403);
}

export function validationError(message: string, details?: unknown): AppError {
  return new AppError('VALIDATION_ERROR', message, 422, details);
}

export function conflict(message: string): AppError {
  return new AppError('CONFLICT', message, 409);
}

export function idempotencyConflict(): AppError {
  return new AppError('IDEMPOTENCY_CONFLICT', STRINGS.errors.idempotencyConflict, 409);
}

/** A versioned edit's `expectedVersion` no longer matches the row (data-model.md §6.4). */
export function versionConflict(): AppError {
  return new AppError('VERSION_CONFLICT', STRINGS.errors.versionConflict, 409);
}

/**
 * A full-account export job create collided with one already
 * `pending`/`running` (verification.md §15.14).
 * The active job's id rides in `details.activeJobId` so the UI
 * re-attaches to the running build rather than starting a second.
 */
export function exportJobActive(activeJobId: string): AppError {
  return new AppError('EXPORT_JOB_ACTIVE', STRINGS.errors.exportJobActive, 409, { activeJobId });
}

/**
 * Download requested on an export job that has not reached `ready`
 * (verification.md §15.14). 409 (not 404): the job
 * exists, the artifact is simply not built yet — the client polls and
 * retries.
 */
export function exportJobNotReady(): AppError {
  return new AppError('EXPORT_JOB_NOT_READY', STRINGS.errors.exportJobNotReady, 409);
}

/**
 * Walk a (possibly wrapped) Error chain looking for the `constraint` property
 * that node-postgres attaches to integrity-constraint violations (23xxx).
 * Returns null when absent — some driver configurations (custom parsers,
 * stripped errors) omit it, in which case callers must fall back.
 */
export function extractPgConstraint(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (!(current instanceof Error)) break;
    const withConstraint = current as Error & { constraint?: string };
    if (typeof withConstraint.constraint === 'string' && withConstraint.constraint.length > 0) {
      return withConstraint.constraint;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Walk a (possibly wrapped) Error chain looking for a 5-char SQLSTATE code.
 * Returns null when no code is found.
 */
export function extractSqlState(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (!(current instanceof Error)) break;
    const withCode = current as Error & { code?: string };
    if (typeof withCode.code === 'string' && /^[0-9A-Z]{5}$/.test(withCode.code)) {
      return withCode.code;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return null;
}

export function notFound(entity: string = STRINGS.entities.resource): AppError {
  return new AppError('NOT_FOUND', STRINGS.errors.notFound(entity), 404);
}

/**
 * The request's method and URL match no registered handler — an unknown
 * URL, or a known one under a verb it does not serve. Distinct from
 * `notFound()` (entity missing on a known endpoint) — see api.md §14.4.1.
 */
export function routeNotFound(): AppError {
  return new AppError('ROUTE_NOT_FOUND', STRINGS.errors.routeNotFound, 404);
}

/**
 * Wrap a 4xx-class non-`AppError` (typically a `FastifyError` from the
 * content-type parser, body-limit, media-type negotiation, or the
 * not-found handler when it bubbles into `setErrorHandler`) in an
 * `AppError` that preserves the original statusCode and surfaces a
 * stable machine-readable code. Returns `null` for non-4xx errors so
 * the caller falls back to `serverError()`.
 *
 * Domain `notFound()` errors are `AppError` instances and are handled
 * upstream of this mapper; a 404 reaching here is therefore route-shaped
 * (no registered handler) rather than domain-shaped (entity missing).
 */
export function mapFastify4xx(
  err: Error & { statusCode?: number; code?: string },
): AppError | null {
  const status = err.statusCode;
  if (typeof status !== 'number' || status < 400 || status >= 500) return null;
  if (status === 404 || err.code === 'FST_ERR_NOT_FOUND') {
    return new AppError('ROUTE_NOT_FOUND', STRINGS.errors.routeNotFound, status);
  }
  return new AppError('VALIDATION_ERROR', STRINGS.errors.invalidInput, status);
}

/**
 * The target resource existed but is permanently unavailable; retry won't
 * help. Distinct from 404 (no representation, may have never existed) and
 * 409 (transient conflict, refetch+retry might resolve). Used when the
 * Papierkorb row is present but the source bytes were lifecycle-reaped
 * ahead of the row reaper (AC-424 race window).
 */
export function gone(message: string): AppError {
  return new AppError('GONE', message, 410);
}

export function rateLimited(): AppError {
  return new AppError('RATE_LIMITED', STRINGS.errors.rateLimited, 429);
}

export function serverError(): AppError {
  return new AppError('SERVER_ERROR', STRINGS.errors.serverError, 500);
}

/**
 * Bulk-download cap exceeded — AC-415. Specialized validation error
 * surfaced with its own code so the UI can render the "too many files /
 * too large" copy without parsing the generic message.
 */
export interface BulkLimitDetails {
  limits: { maxFiles: number; maxBytes: number };
}

export function bulkLimitExceeded(details: BulkLimitDetails): AppError {
  return new AppError('BULK_LIMIT_EXCEEDED', STRINGS.errors.invalidInput, 422, details);
}

/**
 * Per-row envelope unwrap failure — ADR-0024, on the download-url
 * route. The route returns this on a corrupt
 * `wrappedDek` (or `wrappedThumbDek` for thumbnail variant), or when
 * the row's envelope was wrapped to a different recipient than the
 * currently-loaded binary identity (partial key rotation). The SW
 * translates the code to the "Schlüssel nicht verfügbar"
 * placeholder (AC-436). A wholesale "identity not loaded" failure
 * is a different surface (500 SERVER_ERROR — the boot probe blocks
 * startup, so it should never reach a live request).
 */
export function dekUnwrapFailed(): AppError {
  return new AppError('DEK_UNWRAP_FAILED', STRINGS.errors.invalidInput, 422);
}

// ---------------------------------------------------------------------
// Invoice + company-profile domain errors (ADR-0026, api.md §14.4)
// ---------------------------------------------------------------------

/**
 * Mutation rejected on an issued or cancelled invoice row. AC-709 / §6.14:
 * issued rows are write-once at the persistence layer; the route surface
 * rejects PATCH / DELETE / non-cancellation mutations with this code
 * before the persistence-layer backstop fires.
 */
export function invoiceFrozen(): AppError {
  return new AppError('INVOICE_FROZEN', STRINGS.errors.invoiceFrozen, 422);
}

/** Issue rejected: a project in this state cannot issue an invoice of `type` (AC-940, AC-941). */
export function invoiceProjectState(type: InvoiceType): AppError {
  const message =
    type === 'abschlag' ? STRINGS.errors.abschlagProjectState : STRINGS.errors.invoiceProjectState;
  return new AppError('INVOICE_PROJECT_STATE', message, 409);
}

/**
 * Cancel / PDF-download rejected because the row is still a draft.
 * AC-705 (cancel-on-draft) and the PDF download of a draft.
 */
export function invoiceNotIssued(): AppError {
  return new AppError('INVOICE_NOT_ISSUED', STRINGS.errors.invoiceNotIssued, 409);
}

/**
 * Cancel rejected because the row is already cancelled. AC-705.
 */
export function invoiceAlreadyCancelled(): AppError {
  return new AppError('INVOICE_ALREADY_CANCELLED', STRINGS.errors.invoiceAlreadyCancelled, 409);
}

/**
 * Issue / company-profile-upsert rejected because the singleton
 * `company_profile` row lacks one or more fields required for the
 * resolved `taxMode`. AC-698 / AC-723.
 *
 * `details.missingFields` enumerates the offending field paths so the
 * UI can target the right input(s).
 */
export interface CompanyProfileRequiredDetails {
  missingFields: string[];
}

export function companyProfileRequired(details: CompanyProfileRequiredDetails): AppError {
  return new AppError(
    'COMPANY_PROFILE_REQUIRED',
    STRINGS.errors.companyProfileRequired,
    422,
    details,
  );
}

/**
 * Customer delete rejected — at least one of the customer's projects
 * (active or archived) carries an issued or cancelled invoice. AC-532.
 * `details.invoiceCount` carries the count of issued + cancelled rows
 * (drafts excluded — they cascade-delete with their project).
 */
export interface InvoiceRetentionDetails {
  invoiceCount: number;
}

export function customerHasInvoices(details: InvoiceRetentionDetails): AppError {
  return new AppError('CUSTOMER_HAS_INVOICES', STRINGS.errors.customerHasInvoices, 409, details);
}

/**
 * Project purge rejected — the project carries at least one issued or
 * cancelled invoice. AC-504. Distinct from the generic CONFLICT used
 * for the non-archived purge precondition (AC-503).
 */
export function projectHasInvoices(details: InvoiceRetentionDetails): AppError {
  return new AppError('PROJECT_HAS_INVOICES', STRINGS.errors.projectHasInvoices, 409, details);
}

/**
 * User hard-delete rejected — an issued or cancelled invoice references
 * the user as `created_by` / `updated_by`, and the frozen row cannot
 * take the FK's SET NULL. AC-560.
 */
export function userHasInvoices(details: InvoiceRetentionDetails): AppError {
  return new AppError('USER_HAS_INVOICES', STRINGS.errors.userHasInvoices, 409, details);
}

/**
 * Bulk-export rejected — at least one requested invoice id resolves to a
 * draft row. Drafts carry no rendered PDF and have no legal weight, so
 * including them in the ZIP would either yield empty PDFs or surface
 * an INVOICE_NOT_ISSUED mid-stream after partial bytes have already
 * left the wire. `details.invoiceId` is the offending draft's id so the
 * UI can target the row in the user's selection.
 */
export interface DraftNotExportableDetails {
  invoiceId: string;
}

export function draftNotExportable(details: DraftNotExportableDetails): AppError {
  return new AppError('DRAFT_NOT_EXPORTABLE', STRINGS.errors.draftNotExportable, 422, details);
}

/**
 * Bulk-export rejected — the filter matches more invoices than the
 * server is willing to bundle into a single ZIP. The caller must
 * narrow the filter (typically by year) and retry. `details.total` is
 * the matched-row count; `details.cap` is the configured ceiling so
 * the UI can phrase a precise message.
 */
export interface ExportTooLargeDetails {
  total: number;
  cap: number;
}

export function exportTooLarge(details: ExportTooLargeDetails): AppError {
  return new AppError(
    'EXPORT_TOO_LARGE',
    STRINGS.errors.exportTooLarge(details.total, details.cap),
    422,
    details,
  );
}
