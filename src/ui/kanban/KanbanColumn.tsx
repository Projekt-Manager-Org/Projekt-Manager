import type { Ref } from 'react';
import type { StateConfig } from '@/config/stateConfig';
import type { Project } from '@/domain/types';
import { STRINGS } from '@/config/strings';
import { getLateReason } from '@/domain/lateness';
import { useUnreadStore } from '@/state/unreadStore';
import { ProjectCard } from './ProjectCard';
import styles from './KanbanColumn.module.css';

interface KanbanColumnProps {
  ref?: Ref<HTMLDivElement>;
  config: StateConfig;
  projects: Project[];
  collapsed?: boolean;
  onToggleExpand?: () => void;
}

interface HeaderCountProps {
  count: number;
  words: string;
  /** The number alone: a collapsed column has no room for the words. */
  short?: boolean;
  className?: string;
  testId: string;
}

function HeaderCount({ count, words, short, className, testId }: HeaderCountProps) {
  return (
    <span
      className={`${styles.headerCount} ${className}`}
      data-testid={testId}
      aria-label={words}
      title={words}
    >
      {short ? count : words}
    </span>
  );
}

export function KanbanColumn({
  ref,
  config,
  projects,
  collapsed,
  onToggleExpand,
}: KanbanColumnProps) {
  const unreadCount = useUnreadStore((s) => projects.filter((p) => s.projectIds.has(p.id)).length);
  const lateCount = projects.filter((p) => getLateReason(p) !== null).length;
  const tint = config.type === 'action' ? styles.headerAction : '';
  const counts = (
    <>
      {lateCount > 0 && (
        <HeaderCount
          count={lateCount}
          words={STRINGS.late.count(lateCount)}
          short={collapsed}
          className={styles.lateCount}
          testId={`column-late-${config.key}`}
        />
      )}
      {unreadCount > 0 && (
        <HeaderCount
          count={unreadCount}
          words={STRINGS.projects.unreadCount(unreadCount)}
          short={collapsed}
          className={styles.unreadCount}
          testId={`column-unread-${config.key}`}
        />
      )}
    </>
  );
  if (collapsed) {
    return (
      <div
        ref={ref}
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
          {counts}
        </div>
      </div>
    );
  }

  return (
    <div ref={ref} className={styles.column} data-testid={`kanban-column-${config.key}`}>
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
        <div className={styles.headerSignals}>{counts}</div>
      </div>
      <div className={styles.cards}>
        {projects.map((project) => (
          <ProjectCard key={project.id} project={project} />
        ))}
      </div>
    </div>
  );
}
