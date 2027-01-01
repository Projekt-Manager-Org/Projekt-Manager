/**
 * Daten view — storage usage and the full-account export, a server-side job
 * (ADR-0018 / ADR-0024, ui/daten.md §8.11). The browser triggers, follows and
 * downloads; the server builds.
 *
 * Resume (ui/daten.md §8.11.1 step 1): the view subscribes to the job store on
 * mount, whose probe re-attaches to an existing job, so a page reload loses
 * nothing. Dialog open-state is DERIVED, never set from an effect: the dialog
 * is open when the user opened it or while a build is active, until the user
 * closes it. While it is closed, the latest export is shown inline.
 */

import { useEffect, useState } from 'react';
import { STRINGS } from '@/config/strings';
import { usePermission } from '@/hooks/usePermission';
import { useExportJobStore } from '@/state/exportJobStore';
import { exportDownloadFilename } from '@/ui/utils/exportDownloadFilename';
import { MissingFiles } from './MissingFiles';
import { StorageUsageRow } from './StorageUsageRow';
import { VollstaendigerExportDialog } from './VollstaendigerExportDialog';
import styles from './Management.module.css';

export function DatenView() {
  const canExport = usePermission('data:export');

  // User intent toggles. Dialog open-state is DERIVED from these + the job
  // (below), so we never setState from an effect (react-hooks/set-state-in-effect).
  const [exportUserOpened, setExportUserOpened] = useState<boolean>(false);
  const [exportUserClosed, setExportUserClosed] = useState<boolean>(false);

  const exportJob = useExportJobStore((s) => s.job);
  const exportDownloadPath = useExportJobStore((s) => s.downloadPath);

  // Subscribe only when the role holds the permission — defense
  // in depth on top of the server gate; a role without it must not probe the
  // gated job endpoint. The effect only wires the subscription (no setState).
  useEffect(() => {
    if (!canExport) return;
    return useExportJobStore.getState().subscribe();
  }, [canExport]);

  // An explicit close wins until the user reopens the dialog; a fresh mount
  // (route revisit / reload) re-attaches.
  const exportActive = exportJob?.status === 'pending' || exportJob?.status === 'running';
  const exportDialogOpen = !exportUserClosed && (exportUserOpened || exportActive);

  const openExportDialog = () => {
    setExportUserClosed(false);
    setExportUserOpened(true);
  };
  const closeExportDialog = () => {
    setExportUserClosed(true);
    setExportUserOpened(false);
  };

  return (
    <div className={styles.container} data-testid="daten-view">
      <StorageUsageRow />

      {canExport && (
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>{STRINGS.dataExchange.exportHeading}</h3>
          <p className={styles.sectionDescription}>{STRINGS.dataExchange.exportDescription}</p>

          {/* The latest export inline; guarded by !exportDialogOpen so it never
              co-renders with the dialog's own views — one
              `export-job-download` at a time. */}
          {!exportDialogOpen && exportJob && exportActive && (
            <div className={styles.inlineGroup} data-testid="export-job-status">
              <span>
                {STRINGS.dataExchange.exportProgressTitle}:{' '}
                {STRINGS.dataExchange.exportProgressCounter(
                  exportJob.filesDone,
                  exportJob.filesTotal,
                )}
              </span>
            </div>
          )}
          {!exportDialogOpen && exportJob?.status === 'ready' && exportJob.archiveAvailable && (
            <MissingFiles
              heading={STRINGS.dataExchange.exportMissing(
                exportJob.missingFiles.length,
                exportJob.filesTotal,
              )}
              files={exportJob.missingFiles}
            />
          )}
          {!exportDialogOpen && exportJob?.status === 'ready' && (
            <div className={styles.inlineGroup} data-testid="export-job-status">
              {exportJob.archiveAvailable ? (
                <a
                  className={styles.submitButton}
                  href={exportDownloadPath(exportJob.id)}
                  download={exportDownloadFilename()}
                  data-testid="export-job-download"
                >
                  {STRINGS.dataExchange.exportDownloadAction}
                </a>
              ) : (
                <span>{STRINGS.dataExchange.exportArchiveGone}</span>
              )}
            </div>
          )}
          {!exportDialogOpen && exportJob?.status === 'failed' && (
            <div className={styles.inlineGroup} data-testid="export-job-status">
              <span>{exportJob.errorDetail || STRINGS.dataExchange.exportError}</span>
            </div>
          )}

          <div className={styles.inlineGroup}>
            <button
              className={styles.submitButton}
              onClick={openExportDialog}
              data-testid="data-export-button"
            >
              {exportActive
                ? STRINGS.dataExchange.exportShowProgress
                : STRINGS.dataExchange.exportAction}
            </button>
          </div>
        </div>
      )}

      {exportDialogOpen && <VollstaendigerExportDialog onClose={closeExportDialog} />}
    </div>
  );
}
