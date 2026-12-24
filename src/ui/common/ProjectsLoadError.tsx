/**
 * A failed load of the project list, with a retry (AC-839) — the board, the
 * calendar and `Meine Projekte` render it alike.
 */

import { STRINGS } from '@/config/strings';
import { useProjectStore } from '@/state/projectStore';
import styles from './ProjectsLoadError.module.css';

/** Null while the last load succeeded; the error banner otherwise. */
export function ProjectsLoadError() {
  const message = useProjectStore((s) => s.loadError);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  if (message === null) return null;
  return (
    <div className={styles.banner} role="alert">
      <span>
        <strong>{STRINGS.projects.loadFailed}</strong> {message}
      </span>
      <button type="button" className={styles.retry} onClick={() => void fetchProjects()}>
        {STRINGS.projects.loadRetry}
      </button>
    </div>
  );
}
