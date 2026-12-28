/**
 * The planned dates of a project as a button that opens
 * {@link ProjectDatesEditModal}. Shared by the project detail page and the
 * side panel.
 */

import type { Project } from '@/domain/types';
import { formatDateRange } from '@/domain/dateFormat';
import { DetailFieldButton } from './DetailFieldButton';

interface Props {
  project: Project;
  onClick: () => void;
  testId: string;
}

export function ProjectDatesButton({ project, onClick, testId }: Props) {
  return (
    <DetailFieldButton onClick={onClick} testId={testId}>
      {formatDateRange(project.plannedStart ?? undefined, project.plannedEnd ?? undefined)}
    </DetailFieldButton>
  );
}
