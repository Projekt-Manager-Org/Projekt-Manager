/**
 * A failed load of the project list, with a retry (AC-839) — the board, the
 * calendar and `Meine Projekte` render it alike. With `marks`, on the views that
 * mark unread projects, a failed load of the marks too (AC-932).
 */

import { STRINGS } from '@/config/strings';
import { useProjectStore } from '@/state/projectStore';
import { useUnreadStore } from '@/state/unreadStore';
import styles from './ProjectsLoadError.module.css';

/** Null while the last load succeeded; the error banner otherwise. */
export function ProjectsLoadError({ marks = false }: { marks?: boolean }) {
  const projectsError = useProjectStore((s) => s.loadError);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const marksError = useUnreadStore((s) => (marks ? s.loadError : null));
  const fetchMarks = useUnreadStore((s) => s.fetch);
  const message = projectsError ?? marksError;
  if (message === null) return null;

  const retry = () => {
    if (projectsError !== null) void fetchProjects();
    if (marksError !== null) void fetchMarks();
  };
  return (
    <div className={styles.banner} role="alert">
      <span>
        <strong>
          {projectsError !== null ? STRINGS.projects.loadFailed : STRINGS.projects.unreadLoadFailed}
        </strong>{' '}
        {message}
      </span>
      <button type="button" className={styles.retry} onClick={retry}>
        {STRINGS.projects.loadRetry}
      </button>
    </div>
  );
}
