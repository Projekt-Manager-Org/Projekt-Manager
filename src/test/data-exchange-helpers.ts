/** Test helpers for the business data of an export (`ExportService`). */

import type { AuthUser } from '../server/middleware/auth.js';
import type { Envelope } from '../domain/dataExchange.js';
import { ExportService } from '../server/services/ExportService.js';
import { getDb } from './api-helpers.js';

/**
 * An unscoped owner: `ExportService` refuses a scoped caller (ADR-0019). The
 * id is synthetic; nothing stores it.
 */
export const TEST_OWNER: AuthUser = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'inhaber',
  displayName: 'Thomas Berger',
  roles: ['owner'],
  email: null,
  themePreference: 'system',
  pushMuted: false,
};

/** The business data as `data.json` holds it. */
export async function exportEnvelope(caller: AuthUser = TEST_OWNER): Promise<Envelope> {
  return new ExportService(getDb()).export(caller);
}
