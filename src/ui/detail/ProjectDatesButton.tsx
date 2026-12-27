/**
 * The planned dates of a project as a button that opens
 * {@link ProjectDatesEditModal}. Shared by the project detail page and the
 * side panel. Bordered, so that it reads as a control without hover, on a phone.
 */

import type { Project } from '@/domain/types';
import { formatDateRange } from '@/domain/dateFormat';
import styles from './ProjectDatesButton.module.css';

interface Props {
  project: Project;
  onClick: () => void;
  testId: string;
}

export function ProjectDatesButton({ project, onClick, testId }: Props) {
  return (
    <button type="button" className={styles.button} onClick={onClick} data-testid={testId}>
      {formatDateRange(project.plannedStart ?? undefined, project.plannedEnd ?? undefined)}
    </button>
  );
}
