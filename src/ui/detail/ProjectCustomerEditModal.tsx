/**
 * Dialog `Kunde ändern`: another customer for this project (AC-887). The
 * customer's own data is edited in the Kunden view.
 */

import { useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Customer, Project } from '@/domain/types';
import { useProjectStore } from '@/state/projectStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { CustomerPicker } from '@/ui/management/CustomerPicker';
import styles from '@/ui/management/Management.module.css';

interface Props {
  project: Project;
  onClose: () => void;
}

export function ProjectCustomerEditModal({ project, onClose }: Props) {
  const updateProject = useProjectStore((s) => s.updateProject);

  const [picked, setPicked] = useState<Customer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { inFlight, run, whenIdle } = useInFlight();

  const customerId = picked?.id ?? project.customerId;
  const changed = customerId !== project.customerId;

  const handleSave = async () => {
    if (!changed) return;
    setError(null);
    const saved = await run(() => updateProject(project.id, { customerId }));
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

  const { askFirst } = useUnsavedInput(changed, { stored: false, saving: inFlight });
  const close = whenIdle(askFirst(onClose));

  useEscapeKey(close);

  return (
    <div
      className={`${styles.formOverlay} ${styles.formOverlayScrolling}`}
      data-testid="project-customer-modal"
    >
      <form
        className={styles.formPanel}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={styles.formTitle}>{STRINGS.projects.changeCustomer}</h2>

          <CustomerPicker
            label={STRINGS.ui.customer}
            selected={picked ?? project.customer}
            onSelect={setPicked}
          />

          {error && (
            <div className={styles.error} role="status">
              {error}
            </div>
          )}

          <div className={styles.formActions}>
            <button type="button" className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="submit"
              className={styles.submitButton}
              disabled={!changed}
              data-testid="project-customer-save"
            >
              {STRINGS.ui.save}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
