/**
 * What a failed export or import records: the reason the user sees and the
 * technical cause the operator logs. A failure inside the system shows no
 * technical cause (AC-809); the log line carries it (AC-810).
 */

import { STRINGS } from '../../config/strings.js';
import type { MissingUserRefsPayload } from '../../domain/dataExchange.js';
import { AppError } from '../errors.js';
import { formatErrorChain } from '../format-error-chain.js';

/** A failure whose user-facing reason is known; `cause` is the technical one. */
export class JobFailure extends Error {
  constructor(
    readonly reason: string,
    cause: unknown,
  ) {
    super(reason, { cause });
    this.name = 'JobFailure';
  }
}

export interface DescribedFailure {
  /** German, for the job's `errorDetail` and its audit entry. */
  reason: string;
  /** For the operational log only. */
  technical: string;
  /** The error behind `technical`, logged as `err` for its stack. */
  cause: unknown;
}

const FAILURE_DETAIL_MAX_PATHS = 10;

/**
 * An `AppError` refuses the archive's content: its German message plus the
 * archive paths to fix (and, for a missing user, the id the archive names).
 */
function appErrorReason(err: AppError): string {
  let sites: string[] = [];
  if (err.code === 'MISSING_USER_REFS') {
    sites = (err.details as MissingUserRefsPayload).references.map(
      (ref) => `${ref.path}: ${ref.userId}`,
    );
  } else if (Array.isArray(err.details)) {
    sites = (err.details as Array<{ path?: unknown }>)
      .map((issue) => issue.path)
      .filter((path): path is string => typeof path === 'string');
  }
  sites = sites.slice(0, FAILURE_DETAIL_MAX_PATHS);
  // eslint-disable-next-line no-restricted-syntax -- an AppError's message is the user's text
  return sites.length > 0 ? `${err.message} (${sites.join(', ')})` : err.message;
}

export function describeJobFailure(err: unknown): DescribedFailure {
  if (err instanceof JobFailure) {
    return { reason: err.reason, technical: formatErrorChain(err.cause), cause: err.cause };
  }
  if (err instanceof AppError) {
    const reason = appErrorReason(err);
    return { reason, technical: reason, cause: err };
  }
  return {
    reason: STRINGS.dataExchange.failedInternal,
    technical: formatErrorChain(err),
    cause: err,
  };
}
