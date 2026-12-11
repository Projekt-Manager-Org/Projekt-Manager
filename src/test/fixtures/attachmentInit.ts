/**
 * Shared init-payload fixtures for attachment route + service tests.
 *
 * Under ADR-0024 § Init flow the init payload carries plaintext metadata
 * (`fileName`, `mimeType`, `sizeBytes` and, for a photo, `thumbSizeBytes`)
 * and each blob's DEK. The server derives each stored object's size from
 * those and the envelope it wraps; the body's MD5 follows at `sign`
 * (`attachmentUpload.ts`).
 */

import { Buffer } from 'node:buffer';

/** MD5 of the empty string, RFC 1864 base64. Schema-valid placeholder. */
export const STUB_MD5_BASE64 = '1B2M2Y8AsgTpgAmY7PhCfg==';

/**
 * Stable test-default DEK material — 32 bytes of `0x42`, base64-encoded.
 * Routes don't care about the actual key value for non-decrypt tests;
 * pinning a constant keeps fixtures deterministic.
 */
export const STUB_DEK_MATERIAL = Buffer.alloc(32, 0x42).toString('base64');

/** Symmetric default for the thumbnail DEK. Distinct constant so a
 * regression that confused original-vs-thumbnail keys is detectable. */
export const STUB_THUMB_DEK_MATERIAL = Buffer.alloc(32, 0x43).toString('base64');

export interface InitOverrides {
  fileName?: string;
  mimeType?: string;
  /** Plaintext byte count — drives per-file cap + export envelope. */
  sizeBytes?: number;
  label?: string;
  hasThumbnail?: boolean;
  /** Base64 of the 32-byte AES-256-GCM DEK for the original blob. */
  dekMaterial?: string;
  /** Base64 of the 32-byte DEK for the thumbnail blob (photos only). */
  thumbDekMaterial?: string;
  /** Plaintext byte count of the thumbnail (photos only). */
  thumbSizeBytes?: number;
}

/**
 * Build a photo init payload (image MIME, `foto` label, thumbnail by
 * default). Override any field via `overrides`.
 */
export function photoInitBody(overrides: InitOverrides = {}): Record<string, unknown> {
  const hasThumbnail = overrides.hasThumbnail ?? true;
  return {
    fileName: overrides.fileName ?? 'photo.jpg',
    mimeType: overrides.mimeType ?? 'image/jpeg',
    sizeBytes: overrides.sizeBytes ?? 120_000,
    label: overrides.label ?? 'foto',
    hasThumbnail,
    dekMaterial: overrides.dekMaterial ?? STUB_DEK_MATERIAL,
    ...(hasThumbnail
      ? {
          thumbDekMaterial: overrides.thumbDekMaterial ?? STUB_THUMB_DEK_MATERIAL,
          thumbSizeBytes: overrides.thumbSizeBytes ?? 6_000,
        }
      : {}),
  };
}

/**
 * Build a binary init payload (PDF, `rechnung` label, no thumbnail by
 * default). Override any field via `overrides`.
 */
export function binaryInitBody(overrides: InitOverrides = {}): Record<string, unknown> {
  return {
    fileName: overrides.fileName ?? 'doc.pdf',
    mimeType: overrides.mimeType ?? 'application/pdf',
    sizeBytes: overrides.sizeBytes ?? 50_000,
    label: overrides.label ?? 'rechnung',
    hasThumbnail: overrides.hasThumbnail ?? false,
    dekMaterial: overrides.dekMaterial ?? STUB_DEK_MATERIAL,
  };
}
