/**
 * Activity dock compact row — AC-639 (one line), AC-641 (what was changed).
 *
 * The dock surfaces the live audit feed as a glanceable strip — one
 * line per row, no payload drawer. This unit suite pins the row's
 * Aktor · Gegenstand · Beschreibung wiring and the timestamp/data-attribute
 * contract the e2e harness reads back (`data-action`, `data-created-at`,
 * `data-testid="activity-feed-row-<id>"`).
 *
 * The dock-level scenarios (toggle, route hide, Alt+A) live in
 * `src/ui/layout/__tests__/ActivityDock.test.tsx`; this file fences the
 * row component itself so a refactor of the row markup is caught here.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { AuditEntry } from '@/domain/audit';
import { ActivityFeedRowCompact } from '@/ui/audit/ActivityFeedRowCompact';

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 'audit-1',
    createdAt: '2026-05-28T12:30:00Z',
    actorId: 'u-1',
    actorKind: 'user',
    actorReason: null,
    actorDisplayName: 'Ola Owner',
    entityType: 'project',
    entityId: 'p-1',
    entityLabel: '2026-001 Vorgang',
    ancestorEntityLabel: '2026-001 Vorgang',
    action: 'create',
    payload: null,
    correlationId: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe('ActivityFeedRowCompact — AC-639 single-line shape, AC-641 what was changed', () => {
  it('falls back to a neutral "Benutzer" label when actorDisplayName is null', () => {
    render(<ActivityFeedRowCompact entry={makeEntry({ actorDisplayName: null })} />);
    expect(screen.getByTestId('activity-feed-row-audit-1')).toHaveTextContent('Benutzer');
  });

  it('renders System (reason) for a system-actor row', () => {
    render(
      <ActivityFeedRowCompact
        entry={makeEntry({
          actorKind: 'system',
          actorId: null,
          actorDisplayName: null,
          actorReason: 'hidden-reaper',
        })}
      />,
    );
    expect(screen.getByTestId('activity-feed-row-audit-1')).toHaveTextContent(
      'System (hidden-reaper)',
    );
  });

  it('renders bare "System" when actorReason is null', () => {
    render(
      <ActivityFeedRowCompact
        entry={makeEntry({
          actorKind: 'system',
          actorId: null,
          actorDisplayName: null,
          actorReason: null,
        })}
      />,
    );
    const row = screen.getByTestId('activity-feed-row-audit-1');
    expect(row).toHaveTextContent('System');
    expect(row).not.toHaveTextContent('hidden-reaper');
  });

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
        entityType: 'data_import',
        entityLabel: 'Export erstellt',
        ancestorEntityLabel: null,
        action: 'export_built',
      },
      'Export/Import·Export erstellt',
    ],
  ])('#1482: the line says what was changed: %s', (_what, overrides, line) => {
    render(<ActivityFeedRowCompact entry={makeEntry(overrides)} />);
    expect(screen.getByTestId('activity-feed-row-audit-1')).toHaveTextContent(`Ola Owner·${line}`);
  });

  it('exposes data-action and data-created-at for the e2e contract', () => {
    render(<ActivityFeedRowCompact entry={makeEntry({ action: 'transition:forward' })} />);
    const row = screen.getByTestId('activity-feed-row-audit-1');
    expect(row).toHaveAttribute('data-action', 'transition:forward');
    expect(row).toHaveAttribute('data-created-at', '2026-05-28T12:30:00Z');
  });

  it('does NOT render a payload drawer toggle — dock is a glanceable strip', () => {
    render(<ActivityFeedRowCompact entry={makeEntry()} />);
    expect(screen.queryByTestId('activity-feed-drawer-toggle')).toBeNull();
  });

  it('renders the German-formatted timestamp', () => {
    render(<ActivityFeedRowCompact entry={makeEntry()} />);
    // formatDateTimeDE produces DD.MM.YYYY HH:mm in Europe/Berlin.
    // The input 2026-05-28T12:30:00Z lands at 14:30 CEST (UTC+2).
    expect(screen.getByTestId('activity-feed-row-audit-1')).toHaveTextContent(/28\.05\.2026 14:30/);
  });
});
