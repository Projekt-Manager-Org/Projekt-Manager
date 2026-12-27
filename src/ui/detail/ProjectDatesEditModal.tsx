/**
 * Edits both planned dates of a project as one range with one save, so that
 * a project moves past its stored range whichever date is typed first
 * (AC-873). Opened from the project detail page and from the side panel.
 *
 * Saves and closes like {@link SiteAddressEditModal}: a failed save keeps the
 * dialog open with the typed dates and the store's message (AC-755); nothing
 * works while a save is in flight (AC-757). The server checks the range
 * (AC-482).
 */

import { useId, useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Project } from '@/domain/types';
import { useProjectStore } from '@/state/projectStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import managementStyles from '@/ui/management/Management.module.css';
import { dateInputValue } from './dateInputValue';
import styles from './ProjectDetail.module.css';

interface Props {
  project: Project;
  onClose: () => void;
}

export function ProjectDatesEditModal({ project, onClose }: Props) {
  const fieldId = useId();
  const updateDates = useProjectStore((s) => s.updateDates);

  // Read once, on opening: a live refresh must not replace what was typed.
  const [initialStart] = useState(dateInputValue(project.plannedStart));
  const [initialEnd] = useState(dateInputValue(project.plannedEnd));
  const [start, setStart] = useState(initialStart);
  const [end, setEnd] = useState(initialEnd);
  const [error, setError] = useState<string | null>(null);
  const { inFlight, run, whenIdle } = useInFlight();

  const handleSave = async () => {
    // The server would record an unchanged range as a change (AC-623).
    if (start === initialStart && end === initialEnd) {
      onClose();
      return;
    }
    setError(null);
    // Clearing only the start clears the end too. An end typed without a
    // start is sent for the server to refuse, not dropped.
    const clearsBoth = !start && end === initialEnd;
    const saved = await run(() =>
      updateDates(project.id, {
        plannedStart: start || null,
        plannedEnd: clearsBoth ? null : end || null,
      }),
    );
    if (saved === undefined) return; // refused: a save is already in flight
    if (saved) {
      onClose();
      return;
    }
    // Shown inline instead of in the shell banner behind the overlay.
    const { mutationError, clearMutationError } = useProjectStore.getState();
    setError(mutationError);
    clearMutationError();
  };

  const { askFirst } = useUnsavedInput([start, end], {
    saving: inFlight,
    // The side panel holds this dialog, and it stays on a view change.
    onDiscard: onClose,
  });
  const close = whenIdle(askFirst(onClose));

  useEscapeKey(close);

  return (
    <div className={managementStyles.formOverlay} data-testid="project-dates-modal">
      <form
        className={managementStyles.formPanel}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={managementStyles.formTitle}>{STRINGS.ui.dates}</h2>

          <div className={managementStyles.formGroup}>
            <label className={managementStyles.formLabel} htmlFor={`${fieldId}-start`}>
              {STRINGS.ui.dateStart}
            </label>
            <input
              id={`${fieldId}-start`}
              type="date"
              className={managementStyles.formInput}
              value={start}
              onChange={(e) => setStart(e.target.value)}
              data-testid="project-dates-start-input"
              autoFocus
            />
          </div>

          <div className={managementStyles.formGroup}>
            <label className={managementStyles.formLabel} htmlFor={`${fieldId}-end`}>
              {STRINGS.ui.dateEnd}
            </label>
            <input
              id={`${fieldId}-end`}
              type="date"
              className={managementStyles.formInput}
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              data-testid="project-dates-end-input"
            />
          </div>

          {error && (
            <div className={styles.fieldHintError} role="status" data-testid="project-dates-error">
              {error}
            </div>
          )}

          <div className={managementStyles.formActions}>
            <button type="button" className={managementStyles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="submit"
              className={managementStyles.submitButton}
              data-testid="project-dates-save"
            >
              {STRINGS.ui.save}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
