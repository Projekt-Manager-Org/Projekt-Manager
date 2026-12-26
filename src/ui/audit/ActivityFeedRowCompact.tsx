/**
 * Single-line compact row for the activity dock (AC-639).
 *
 * The dock is a glanceable strip docked at the bottom of the shell; it
 * is NOT a detail view. So a row collapses to one line:
 *
 *   <Aktor> · <Gegenstand> · <Beschreibung>        <DD.MM.YYYY HH:mm>
 *
 *   - Aktor: user displayName or "System" with reason.
 *   - Gegenstand: the entry's project or, without one, the entity's type
 *     and recorded name (AC-641, `describeAuditSubject`).
 *   - Beschreibung: one-line German description (`describeAuditChange`).
 *
 * No drawer / no payload toggle — the detailed payload view lives on
 * the Aktivität page (ui/management.md §8.13). The dock-row drops the
 * `data-has-payload` data-attribute that the other layouts expose for
 * the same reason: there is no drawer to gate.
 *
 * E2E contract still pins (same as the list/table variants):
 *   - `data-action`     — the raw action string.
 *   - `data-created-at` — the ISO timestamp for newest-first checks.
 */

import type { AuditEntry } from '@/domain/audit';
import { describeAuditChange, describeAuditSubject } from '@/domain/auditRowDescription';
import { formatDateTimeDE } from '@/domain/dateFormat';
import { STRINGS } from '@/config/strings';
import styles from './ActivityFeedRowCompact.module.css';

interface Props {
  entry: AuditEntry;
}

function resolveActorLabel(entry: AuditEntry): { label: string; isSystem: boolean } {
  if (entry.actorKind === 'system') {
    const reason = entry.actorReason;
    return {
      label: reason ? `${STRINGS.audit.system} (${reason})` : STRINGS.audit.system,
      isSystem: true,
    };
  }
  return {
    label: entry.actorDisplayName ?? STRINGS.audit.userNeutral,
    isSystem: false,
  };
}

export function ActivityFeedRowCompact({ entry }: Props) {
  const description = describeAuditChange(entry);
  const actor = resolveActorLabel(entry);
  const subject = describeAuditSubject(entry);

  return (
    <div
      className={styles.row}
      data-testid={`activity-feed-row-${entry.id}`}
      data-action={entry.action}
      data-created-at={entry.createdAt}
    >
      <span className={styles.body} title={`${actor.label} · ${subject} · ${description}`}>
        <span className={actor.isSystem ? styles.actorSystem : styles.actor}>{actor.label}</span>
        <span className={styles.separator} aria-hidden="true">
          ·
        </span>
        <span className={styles.subject}>{subject}</span>
        <span className={styles.separator} aria-hidden="true">
          ·
        </span>
        <span className={styles.description}>{description}</span>
      </span>
      <span className={styles.timestamp}>{formatDateTimeDE(entry.createdAt)}</span>
    </div>
  );
}
