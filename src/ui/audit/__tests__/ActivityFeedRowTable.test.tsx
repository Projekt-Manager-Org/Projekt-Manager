/** A row of the Aktivität view: time, who, and what was changed (AC-641). */
import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { AuditEntry } from '@/domain/audit';
import { auditEntry } from '@/test/fixtures/auditEntries';
import { ActivityFeedRowTable } from '@/ui/audit/ActivityFeedRowTable';

const PROJECT = '2026-001 Vorgang';
const NO_PROJECT = { ancestorEntityLabel: null };
const SYSTEM = { actorKind: 'system', actorId: null, actorDisplayName: null } as const;

it.each<[string, Partial<AuditEntry>, cells: string[]]>([
  ['a project', {}, ['Ola Owner', PROJECT, `Projekt${PROJECT}`, 'Erstellt']],
  [
    'an attachment',
    { entityType: 'attachment', entityLabel: 'plan.pdf', action: 'attachment:hide' },
    ['Ola Owner', PROJECT, 'Anhangplan.pdf', 'In Papierkorb verschoben'],
  ],
  [
    'an assignment',
    { entityType: 'project_worker', entityLabel: 'Jan Nowak', action: 'delete' },
    ['Ola Owner', PROJECT, 'ZuweisungJan Nowak', 'Gelöscht'],
  ],
  [
    'a draft, which has no number yet: its id',
    { entityType: 'invoice', entityLabel: null, entityId: 'i-1' },
    ['Ola Owner', PROJECT, 'Rechnungi-1', 'Erstellt'],
  ],
  [
    'a customer, changed by a user deleted since',
    {
      entityType: 'customer',
      entityLabel: 'Huber GmbH',
      actorId: null,
      actorDisplayName: null,
      ...NO_PROJECT,
    },
    ['Benutzer', '—', 'KundeHuber GmbH', 'Erstellt'],
  ],
  [
    'an export, ended by the system',
    {
      entityType: 'data_import',
      entityLabel: 'Export erstellt',
      action: 'export_built',
      ...SYSTEM,
      actorReason: 'data_import',
      ...NO_PROJECT,
    },
    ['System (data_import)', '—', 'Export/ImportExport erstellt', 'Export erstellt'],
  ],
])('AC-641: the table says who changed what: %s', (_what, overrides, cells) => {
  render(
    <table>
      <tbody>
        <ActivityFeedRowTable entry={auditEntry(overrides)} />
      </tbody>
    </table>,
  );
  const text = screen.getAllByRole('cell').map((cell) => cell.textContent);
  expect(text.slice(0, 5)).toEqual(['28.05.2026 14:30', ...cells]);
});
