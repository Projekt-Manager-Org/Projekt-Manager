/** The failed load of a project's attachments, alike in gallery and binary list (AC-808). */

import { useAttachmentStore } from '@/state/attachmentStore';
import { ListLoadError } from './ListLoadError';

/** Null while the project's list loaded; the error banner otherwise. */
export function AttachmentListLoadError({ projectId }: { projectId: string }) {
  const message = useAttachmentStore((s) => s.loadErrorByProject[projectId]);
  const fetchForProject = useAttachmentStore((s) => s.fetchForProject);
  if (message === undefined) return null;
  return <ListLoadError message={message} onRetry={() => void fetchForProject(projectId)} />;
}
