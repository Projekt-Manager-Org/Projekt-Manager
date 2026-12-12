/**
 * Placeholder envelope for tests that seed storage through
 * `StorageClient.upload` and do not assert on the envelope itself.
 * `upload` requires one so no production writer can drop it (AC-439);
 * tests that do assert on it build their own.
 *
 * Shape-valid (the age header line), so the body header builds; it
 * unwraps under no key.
 */

import type { ObjectEnvelope } from '../../server/storage/objectMetadata.js';

export const TEST_OBJECT_ENVELOPE: ObjectEnvelope = {
  wrappedDek: Buffer.from('age-encryption.org/v1\n-> test\n').toString('base64'),
};
