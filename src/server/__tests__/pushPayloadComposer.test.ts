import { it, expect } from 'vitest';
import { composePushPayload } from '../services/pushPayloadComposer.js';

it.each([
  ['last-run-failed', 'Backup: fehlgeschlagen'],
  ['drill-failed', 'Drill: fehlgeschlagen'],
  ['backup-never-run', 'Backup: noch nie ausgeführt'],
  ['drill-never-run', 'Drill: noch nie ausgeführt'],
  ['backup-stale', 'Backup: veraltet'],
  ['backup-aging', 'Backup: wird alt'],
  ['drill-expired', 'Drill: überfällig'],
  ['drill-stale', 'Backup: aktuell, Drill-Schlüssel neu laden'],
  ['mirror-failed', 'Backup: Statuskopie fehlgeschlagen'],
])('AC-650: a backup.failed push for %s reads "%s"', (reason, body) => {
  expect(composePushPayload('backup.failed', null, { reason }).body).toBe(body);
});
