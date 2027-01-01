/** The counters above the board and its filter (spec ui/workflow-views.md §8.2.3). */

import { STRINGS } from '@/config/strings';
import type { BoardFilter } from '@/state/uiStore';
import { useUnreadStore } from '@/state/unreadStore';
import styles from './BoardFilterBar.module.css';

interface BoardFilterBarProps {
  filter: BoardFilter | null;
  /** How many projects on the board match each filter. */
  counts: Record<BoardFilter, number>;
  onFilter: (filter: BoardFilter | null) => void;
}

export function BoardFilterBar({ filter, counts, onFilter }: BoardFilterBarProps) {
  const marksKnown = useUnreadStore((s) => s.loaded && s.loadError === null);

  const counter = (counted: BoardFilter, label: string, className: string | undefined) => (
    <button
      type="button"
      className={`${styles.counter} ${className}`}
      aria-pressed={filter === counted}
      disabled={counts[counted] === 0}
      onClick={() => onFilter(filter === counted ? null : counted)}
    >
      {label}
    </button>
  );

  return (
    <div className={styles.bar}>
      {counter('late', STRINGS.late.count(counts.late), styles.late)}
      {(counts.unread > 0 || marksKnown) &&
        counter('unread', STRINGS.projects.unreadCount(counts.unread), styles.unread)}
      {filter === 'noDates' && <span>{STRINGS.ui.projectsNoDates(counts.noDates)}</span>}
      {filter !== null && (
        <button type="button" className={styles.clear} onClick={() => onFilter(null)}>
          {STRINGS.ui.clearFilter}
        </button>
      )}
    </div>
  );
}
