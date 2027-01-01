import type { StateConfig } from '@/config/stateConfig';
import type { Project } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { getLateReason } from '@/domain/lateness';
import { useUnreadStore } from '@/state/unreadStore';
import { UnreadMark } from '@/ui/common/UnreadMark';
import { ProjectCard } from './ProjectCard';
import styles from './KanbanColumn.module.css';

interface KanbanColumnProps {
  config: StateConfig;
  projects: Project[];
  collapsed?: boolean;
  onToggleExpand?: () => void;
}

export function KanbanColumn({ config, projects, collapsed, onToggleExpand }: KanbanColumnProps) {
  const holdsUnread = useUnreadStore((s) => projects.some((p) => s.projectIds.has(p.id)));
  const lateCount = projects.filter((p) => getLateReason(p) !== null).length;
  const tint = config.type === 'action' ? styles.headerAction : '';
  if (collapsed) {
    return (
      <div
        className={`${styles.column} ${styles.columnCollapsed}`}
        data-testid={`kanban-column-${config.key}`}
        onClick={onToggleExpand}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') onToggleExpand?.();
        }}
      >
        <div className={`${styles.collapsedHeader} ${tint}`} style={{ borderColor: config.color }}>
          <span className={styles.collapsedLabel}>{config.label}</span>
          <span className={styles.collapsedCount} data-testid={`column-count-${config.key}`}>
            {projects.length}
          </span>
          {lateCount > 0 && (
            <span
              className={styles.lateCount}
              data-testid={`column-late-${config.key}`}
              aria-label={STRINGS.late.count(lateCount)}
              title={STRINGS.late.count(lateCount)}
            >
              {lateCount}
            </span>
          )}
          {holdsUnread && <UnreadMark />}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.column} data-testid={`kanban-column-${config.key}`}>
      <div
        className={`${styles.header} ${tint}`}
        style={{ borderBottomColor: config.color }}
        data-testid={`column-header-${config.key}`}
        onClick={onToggleExpand}
        role={onToggleExpand ? 'button' : undefined}
        tabIndex={onToggleExpand ? 0 : undefined}
        onKeyDown={
          onToggleExpand
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') onToggleExpand();
              }
            : undefined
        }
      >
        <div className={styles.headerTop}>
          <span className={styles.label}>
            {config.label} (
            <span data-testid={`column-count-${config.key}`}>{projects.length}</span>)
          </span>
          {onToggleExpand && (
            <span className={styles.collapseChevron} aria-hidden="true">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="15 6 9 12 15 18" />
              </svg>
            </span>
          )}
        </div>
        <div className={styles.headerSignals}>
          {lateCount > 0 && (
            <span className={styles.lateCount} data-testid={`column-late-${config.key}`}>
              {STRINGS.late.count(lateCount)}
            </span>
          )}
        </div>
      </div>
      <div className={styles.cards}>
        {projects.map((project) => (
          <ProjectCard key={project.id} project={project} />
        ))}
      </div>
    </div>
  );
}
