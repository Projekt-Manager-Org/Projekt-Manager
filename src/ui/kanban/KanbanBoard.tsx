import { useEffect } from 'react';
import { getLateReason } from '@/domain/lateness';
import { lacksDates } from '@/domain/plannedDates';
import type { Project } from '@/domain/types';
import { useActiveProjects, useProjectStore } from '@/state/projectStore';
import { useUIStore, type BoardFilter } from '@/state/uiStore';
import { useUnreadStore } from '@/state/unreadStore';
import { ProjectsLoadState } from '@/ui/common/ProjectsLoadState';
import { BoardColumns } from './BoardColumns';
import { BoardFilterBar } from './BoardFilterBar';

export function KanbanBoard() {
  const projects = useActiveProjects();
  const loading = useProjectStore((s) => s.loading);
  const loadFailed = useProjectStore((s) => s.loadError !== null);

  if (loading || (loadFailed && projects.length === 0)) return <ProjectsLoadState marks />;

  return (
    <>
      <ProjectsLoadState marks />
      <LoadedBoard projects={projects} />
    </>
  );
}

function LoadedBoard({ projects }: { projects: Project[] }) {
  const unreadIds = useUnreadStore((s) => s.projectIds);
  const chosenFilter = useUIStore((s) => s.boardFilter);
  const setBoardFilter = useUIStore((s) => s.setBoardFilter);

  const matches: Record<BoardFilter, Project[]> = {
    late: projects.filter((p) => getLateReason(p) !== null),
    unread: projects.filter((p) => unreadIds.has(p.id)),
    noDates: projects.filter(lacksDates),
  };
  const filter = chosenFilter !== null && matches[chosenFilter].length > 0 ? chosenFilter : null;

  // Without this, the filter would come back with the next match (AC-958).
  useEffect(() => {
    if (filter !== chosenFilter) setBoardFilter(filter);
  }, [filter, chosenFilter, setBoardFilter]);

  return (
    <>
      <BoardFilterBar
        filter={filter}
        counts={{
          late: matches.late.length,
          unread: matches.unread.length,
          noDates: matches.noDates.length,
        }}
        onFilter={setBoardFilter}
      />
      {/* The key drops what the user expanded or collapsed: a filter expands every match (AC-956). */}
      <BoardColumns
        key={filter}
        projects={filter === null ? projects : matches[filter]}
        filtered={filter !== null}
      />
    </>
  );
}
