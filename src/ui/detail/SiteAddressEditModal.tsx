/**
 * Modal wrapper around {@link SiteAddressGroup} for the project detail
 * page. Replaces the inline edit panel — see ui/project-detail.md
 * §8.15.2.
 *
 * Behaviour:
 *   - Loads the current `siteAddress` into the group; the toggle ON path
 *     submits `null`, the OFF path submits the trimmed triple. AC-483,
 *     AC-484.
 *   - Surfaces the AC-485 partial-fill validation message inline.
 *   - Save dispatches PATCH via the project store; on success the modal
 *     closes. On failure it stays open with the store's message (AC-755)
 *     so the user can retry.
 *   - Escape / Cancel close it; neither works while a save is in flight
 *     (AC-757).
 */

import { useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Address } from '@/domain/types';
import { useProjectStore } from '@/state/projectStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { SiteAddressGroup, type SiteAddressGroupHandle } from '@/ui/management/SiteAddressGroup';
import managementStyles from '@/ui/management/Management.module.css';
import styles from './ProjectDetail.module.css';

interface Props {
  projectId: string;
  initial: Address | null;
  /**
   * Customer's billing address — surfaced through the group so the
   * disabled inputs visually reflect the address the project will
   * inherit when the toggle is ON. `null` when the customer has no
   * stored address.
   */
  customerAddress: Address | null;
  onClose: () => void;
}

export function SiteAddressEditModal({ projectId, initial, customerAddress, onClose }: Props) {
  const updateProject = useProjectStore((s) => s.updateProject);

  const handleRef = useRef<SiteAddressGroupHandle | null>(null);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { inFlight, run, whenIdle } = useInFlight();

  const handleSave = async () => {
    const result = handleRef.current?.read() ?? { kind: 'valid', value: null };
    if (result.kind === 'partial') {
      setError(STRINGS.projects.siteAddressPartial);
      return;
    }
    setError(null);
    const saved = await run(() => updateProject(projectId, { siteAddress: result.value }));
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

  const { askFirst } = useUnsavedInput(changed, { saving: inFlight });
  const close = whenIdle(askFirst(onClose));

  useEscapeKey(close);

  return (
    <div className={managementStyles.formOverlay} data-testid="site-address-modal">
      <form
        className={managementStyles.formPanel}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={managementStyles.formTitle}>{STRINGS.projects.siteAddressLabel}</h2>

          <SiteAddressGroup
            initial={initial}
            customerAddress={customerAddress}
            handleRef={handleRef}
            onChanged={setChanged}
          />

          {error && (
            <div
              className={styles.fieldHintError}
              role="status"
              data-testid="project-site-address-error"
            >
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
              data-testid="project-site-save"
            >
              {STRINGS.ui.save}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
