/** A line of the activity dock: who, what was changed (AC-641), and when. */
import { expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { AuditEntry } from '@/domain/audit';
import { auditEntry } from '@/test/fixtures/auditEntries';
import { ActivityFeedRowCompact } from '@/ui/audit/ActivityFeedRowCompact';

function lineOf(overrides: Partial<AuditEntry>): string | null {
  return render(<ActivityFeedRowCompact entry={auditEntry(overrides)} />).container.textContent;
}

it.each<[string, Partial<AuditEntry>, string]>([
  ['a project', {}, '2026-001 Vorgang·Erstellt'],
  [
    'an invoice draft',
    { entityType: 'invoice', entityLabel: null },
    '2026-001 Vorgang·Rechnung: Erstellt',
  ],
  [
    'an issued invoice',
    { entityType: 'invoice', entityLabel: '2026-0007', action: 'invoice:issue' },
    '2026-001 Vorgang·Rechnung ausgestellt',
  ],
  [
    'an attachment',
    { entityType: 'attachment', entityLabel: 'plan.pdf', action: 'attachment:hide' },
    '2026-001 Vorgang·Anhang: In Papierkorb verschoben',
  ],
  [
    'an assignment',
    {
      entityType: 'project_worker',
      payload: { before: {}, after: { displayName: 'Jan Nowak' } },
    },
    '2026-001 Vorgang·Mitarbeiter zugewiesen: Jan Nowak',
  ],
  [
    'a customer',
    { entityType: 'customer', entityLabel: 'Huber GmbH', ancestorEntityLabel: null },
    'Kunde Huber GmbH·Erstellt',
  ],
  [
    'a user',
    {
      entityType: 'user',
      entityLabel: 'Jan Nowak',
      ancestorEntityLabel: null,
      action: 'password-reset',
    },
    'Benutzer Jan Nowak·Passwort zurückgesetzt',
  ],
  [
    'a company profile without a name',
    {
      entityType: 'company_profile',
      entityLabel: null,
      ancestorEntityLabel: null,
      action: 'update',
    },
    'Firmenprofil·Aktualisiert',
  ],
  [
    'an export, whose recorded name is its outcome',
    {
      entityType: 'data_export',
      entityLabel: 'Export erstellt',
      ancestorEntityLabel: null,
      action: 'export_built',
    },
    'Export·Export erstellt',
  ],
])('#1482, AC-641: the line says who changed what: %s', (_what, overrides, line) => {
  expect(lineOf(overrides)).toBe(`Ola Owner·${line}28.05.2026 14:30`);
});

const FAMILIE = { recipient: { name: 'Familie Müller', address: { city: 'Köln' } } };
const PETERS = { recipient: { name: 'Herr Peters', address: { city: 'Köln' } } };
const MOVED = { recipient: { name: 'Herr Peters', address: { city: 'Bonn' } } };

it.each([
  {
    changed: 'only its recipient',
    payload: { before: FAMILIE, after: PETERS },
    line: 'Empfänger geändert: Familie Müller → Herr Peters',
  },
  {
    changed: "only its recipient's address",
    payload: { before: PETERS, after: MOVED },
    line: 'Empfänger geändert',
  },
  {
    changed: 'its lines and its recipient, not reduced to the recipient',
    payload: { before: { lines: [], ...FAMILIE }, after: { lines: [{}], ...PETERS } },
    line: 'Aktualisiert',
  },
])('#1578: the line names an invoice draft and what changed: $changed', ({ payload, line }) => {
  const entry = { entityType: 'invoice', entityLabel: null, action: 'update', payload } as const;
  expect(lineOf(entry)).toBe(
    `Ola Owner·2026-001 Vorgang·Rechnungsentwurf: ${line}28.05.2026 14:30`,
  );
});

it.each<[string, Partial<AuditEntry>, string]>([
  ['a user deleted since', { actorDisplayName: null }, 'Benutzer'],
  ['the system, with its reason', { actorKind: 'system', actorReason: 'x' }, 'System (x)'],
])('AC-641: the line names %s', (_who, overrides, actor) => {
  expect(lineOf(overrides)).toBe(`${actor}·2026-001 Vorgang·Erstellt28.05.2026 14:30`);
});
