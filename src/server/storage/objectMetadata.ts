/**
 * Self-describing objects (data-model.md §5.13, ADR-0024 § Self-describing
 * objects): every object the app writes carries what it takes to decrypt
 * it without its `attachments` row. Format version 2 carries the wrapped
 * envelope in the body header (`domain/objectBody.ts`) and only the
 * version — plus, on a rendered invoice PDF, its number — as S3 user
 * metadata (`x-amz-meta-<name>`). Version 1, written before #1240,
 * carries the envelope in metadata too; it is read, never written.
 *
 * This module owns the wire names and the encode/decode pair so the write
 * paths and the recovery path cannot drift apart.
 */

import { WRAPPED_DEK_CURRENT_VERSION } from '../../domain/attachments.js';

/** Metadata names as S3 user-metadata keys (no `x-amz-meta-` prefix). */
export const OBJECT_METADATA_KEYS = {
  /** Version 1 only: base64 of the wrapped envelope. */
  wrappedDek: 'wrapped-dek',
  wrappedDekVersion: 'wrapped-dek-version',
  invoiceNumber: 'invoice-number',
} as const;

/** What a server-side writer supplies for an object it stores. */
export interface ObjectEnvelope {
  /** base64 of the age-wrapped DEK that encrypts this object; goes into the body header. */
  wrappedDek: string;
  /** Only on rendered invoice PDFs. */
  invoiceNumber?: string;
}

/** Encode for the SDK's `Metadata` field / presigned PUT headers: always the current version. */
export function toObjectMetadata(invoiceNumber?: string): Record<string, string> {
  return {
    [OBJECT_METADATA_KEYS.wrappedDekVersion]: String(WRAPPED_DEK_CURRENT_VERSION),
    ...(invoiceNumber !== undefined ? { [OBJECT_METADATA_KEYS.invoiceNumber]: invoiceNumber } : {}),
  };
}

export interface DecodedObjectMetadata {
  /** The stored version; undefined when absent or not an integer. Never defaulted. */
  wrappedDekVersion: number | undefined;
  /** The version-1 envelope, base64; undefined when absent. */
  legacyWrappedDek: string | undefined;
  /**
   * Independent of the envelope fields: a version whose envelope is
   * missing or malformed may still carry a readable number, and the
   * post-restore numbering bump needs it (AC-368).
   */
  invoiceNumber: string | undefined;
}

/** Decode metadata read back from storage. */
export function fromObjectMetadata(raw: Record<string, string> | undefined): DecodedObjectMetadata {
  const versionText = raw?.[OBJECT_METADATA_KEYS.wrappedDekVersion];
  const version = versionText !== undefined ? Number(versionText) : NaN;
  return {
    wrappedDekVersion: Number.isInteger(version) ? version : undefined,
    legacyWrappedDek: raw?.[OBJECT_METADATA_KEYS.wrappedDek] || undefined,
    invoiceNumber: raw?.[OBJECT_METADATA_KEYS.invoiceNumber] || undefined,
  };
}
