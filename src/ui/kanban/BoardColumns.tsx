import { useCallback, useEffect, useRef, useState } from 'react';
import { STATE_CONFIGS } from '@/config/stateConfig';
import type { WorkflowState } from '@/config/stateConfig';
import type { Project } from '@/domain/types';
import { useCollapseTier } from './useCollapseTier';
import { KanbanColumn } from './KanbanColumn';
import styles from './KanbanBoard.module.css';

interface BoardColumnsProps {
  projects: Project[];
  /** A filtered board collapses its empty columns, whatever its width. */
  filtered: boolean;
}

export function BoardColumns({ projects, filtered }: BoardColumnsProps) {
  const activeTier = useCollapseTier();
  // Per-column override of the automatic collapse. `true` = forced collapsed,
  // `false` = forced expanded, absent = automatic.
  const [userOverride, setUserOverride] = useState<Map<WorkflowState, boolean>>(new Map());

  const toggleCollapsed = useCallback((key: WorkflowState, currentlyCollapsed: boolean) => {
    setUserOverride((prev) => {
      const next = new Map(prev);
      next.set(key, !currentlyCollapsed);
      return next;
    });
  }, []);

  const firstMatch = filtered
    ? STATE_CONFIGS.find(({ key }) => projects.some((p) => p.status === key))?.key
    : undefined;
  const firstMatchRef = useRef<HTMLDivElement>(null);
  // On a phone the collapsed columns before it can push it out of view.
  useEffect(() => {
    firstMatchRef.current?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, []);

  return (
    <div className={styles.board} data-testid="kanban-board">
      {STATE_CONFIGS.map((config) => {
        const columnProjects = projects
          .filter((p) => p.status === config.key)
          .sort(
            (a, b) => new Date(a.statusChangedAt).getTime() - new Date(b.statusChangedAt).getTime(),
          );

        const autoCollapsed = filtered
          ? columnProjects.length === 0
          : activeTier > 0 && config.collapseTier >= activeTier;
        const collapsed = userOverride.get(config.key) ?? autoCollapsed;

        return (
          <KanbanColumn
            key={config.key}
            ref={config.key === firstMatch ? firstMatchRef : undefined}
            config={config}
            projects={columnProjects}
            collapsed={collapsed}
            onToggleExpand={() => toggleCollapsed(config.key, collapsed)}
          />
        );
      })}
    </div>
  );
}
