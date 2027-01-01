/**
 * What the board, the calendar and `Meine Projekte` say about loading the
 * projects: that it is running (AC-951), or that it failed, with a retry
 * (AC-839). With `marks`, on the views that mark unread projects, a failed load
 * of the marks too (AC-932).
 */

import { STRINGS } from '@/config/strings';
import { useProjectStore } from '@/state/projectStore';
import { useUnreadStore } from '@/state/unreadStore';
import styles from './ProjectsLoadState.module.css';

/** Null once the projects are loaded and no load has failed since. */
export function ProjectsLoadState({ marks = false }: { marks?: boolean }) {
  const loading = useProjectStore((s) => s.loading);
  const projectsError = useProjectStore((s) => s.loadError);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const marksError = useUnreadStore((s) => (marks ? s.loadError : null));
  const fetchMarks = useUnreadStore((s) => s.fetch);
  const message = projectsError ?? marksError;

  const retry = () => {
    if (projectsError !== null) void fetchProjects();
    if (marksError !== null) void fetchMarks();
  };
  return (
    <>
      {message !== null && (
        <div className={styles.banner} role="alert">
          <span>
            <strong>
              {projectsError !== null
                ? STRINGS.projects.loadFailed
                : STRINGS.projects.unreadLoadFailed}
            </strong>{' '}
            {message}
          </span>
          <button type="button" className={styles.retry} onClick={retry}>
            {STRINGS.projects.loadRetry}
          </button>
        </div>
      )}
      {loading && <p className={styles.loading}>{STRINGS.ui.loading}</p>}
    </>
  );
}
