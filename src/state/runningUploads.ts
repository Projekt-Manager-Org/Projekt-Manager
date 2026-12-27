/**
 * Signing out (AC-880), a reload and closing the page (AC-879) end the running
 * uploads, so each asks first. Another view does not end them (AC-827).
 */

import { STRINGS } from '@/config/strings';
import { useAttachmentStore } from './attachmentStore';
import { useConfirmStore } from './confirmStore';

function hasRunningUploads(): boolean {
  const uploads = Object.values(useAttachmentStore.getState().pendingUploads);
  return uploads.some((upload) => upload.status !== 'failed');
}

/** The browser shows its own question, with its own text. */
function askBrowser(event: BeforeUnloadEvent) {
  event.preventDefault();
}

useAttachmentStore.subscribe(() => {
  if (hasRunningUploads()) window.addEventListener('beforeunload', askBrowser);
  else window.removeEventListener('beforeunload', askBrowser);
});

/** Whether signing out may end the uploads: none runs, or the user agreed. */
export async function confirmEndUploads(): Promise<boolean> {
  if (!hasRunningUploads()) return true;
  return useConfirmStore.getState().request(STRINGS.auth.logoutDuringUploadConfirm, {
    confirmLabel: STRINGS.auth.logout,
    cancelLabel: STRINGS.auth.staySignedIn,
    focusCancel: true,
  });
}
