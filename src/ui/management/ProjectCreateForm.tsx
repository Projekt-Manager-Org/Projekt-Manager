/**
 * Create form for a new project. Owns its own field state and the
 * idempotent-UUID machinery. Returns control via onClose when the user
 * cancels or a successful/idempotency-conflict create lands.
 */

import { useId, useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import type { Customer } from '@/domain/types';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { takeError, useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { useProjectNumber } from '@/hooks/useProjectNumber';
import { useProjectManagementStore } from '@/state/projectManagementStore';
import { LockFieldset } from '../common/LockFieldset';
import { CustomerPicker } from './CustomerPicker';
import { ProjectNumberVerdict } from './ProjectNumberVerdict';
import { SiteAddressGroup, type SiteAddressGroupHandle } from './SiteAddressGroup';
import styles from './Management.module.css';

interface Props {
  onClose: () => void;
}

export function ProjectCreateForm({ onClose }: Props) {
  const fieldId = useId();
  const createProject = useProjectManagementStore((s) => s.createProject);
  const error = useProjectManagementStore((s) => s.error);
  const clearError = useProjectManagementStore((s) => s.clearError);

  const [title, setTitle] = useState('');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [siteAddressChanged, setSiteAddressChanged] = useState(false);
  const { inFlight, run, whenIdle } = useInFlight();
  // Surfaces the AC-485 all-or-none Baustelle validation. Cleared on
  // every fresh submit attempt; only set when read() returns `partial`.
  const [siteAddressError, setSiteAddressError] = useState<string | null>(null);

  // Client-supplied UUID for idempotent create. Stable across re-renders
  // so a retry after a transient failure replays rather than duplicating.
  const createIdRef = useRef<string>(crypto.randomUUID());

  // Imperative handle on the Baustelle group — read at submit time so the
  // group owns its draft and the parent never reaches into its internals.
  const siteAddressRef = useRef<SiteAddressGroupHandle | null>(null);

  const numberField = useProjectNumber(true);
  const number = numberField.number.trim();

  const handleCreate = async () => {
    if (!number || !title.trim() || !customer) return;

    // AC-485: all-or-none on the Baustelle group. `read()` distinguishes
    // a valid value (null OR full triple) from a partial fill; partial
    // blocks submit and surfaces the German validation hint.
    const siteResult = siteAddressRef.current?.read() ?? { kind: 'valid', value: null };
    if (siteResult.kind === 'partial') {
      setSiteAddressError(STRINGS.projects.siteAddressPartial);
      return;
    }
    setSiteAddressError(null);

    const outcome = await run(
      async () => {
        const result = await createProject({
          id: createIdRef.current,
          number,
          title: title.trim(),
          customerId: customer.id,
          siteAddress: siteResult.value,
        });
        // Inside the lock: the refused number cannot be sent again meanwhile.
        if (result.status === 'number_taken') await numberField.replaceTaken();
        return result;
      },
      () => takeError(useProjectManagementStore),
    );

    if (outcome?.status === 'ok' || outcome?.status === 'conflict') {
      onClose();
    }
  };

  const { askFirst } = useUnsavedInput(
    [numberField.changed, title, customer?.id, siteAddressChanged],
    { saving: inFlight },
  );
  const close = whenIdle(
    askFirst(() => {
      // Cancelling dismisses a failed attempt; the list must not show it.
      clearError();
      onClose();
    }),
  );

  useEscapeKey(close);

  return (
    <div className={styles.formOverlay}>
      <form
        className={styles.formPanel}
        onSubmit={(e) => {
          e.preventDefault();
          void handleCreate();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={styles.formTitle}>
            {STRINGS.entities.project} {STRINGS.ui.create}
          </h2>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-number`}>
              {STRINGS.ui.number} *
            </label>
            <input
              id={`${fieldId}-number`}
              className={styles.formInput}
              value={numberField.number}
              onChange={(e) => numberField.type(e.target.value)}
              onBlur={numberField.check}
              data-testid="project-number-input"
            />
            <ProjectNumberVerdict status={numberField.status} number={number} />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-title`}>
              {STRINGS.ui.title} *
            </label>
            <input
              id={`${fieldId}-title`}
              className={styles.formInput}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="project-title-input"
              autoFocus
            />
          </div>

          <CustomerPicker
            label={`${STRINGS.ui.customer} *`}
            selected={customer}
            onSelect={setCustomer}
          />

          <SiteAddressGroup
            initial={null}
            customerAddress={customer?.address ?? null}
            handleRef={siteAddressRef}
            onChanged={setSiteAddressChanged}
          />
          {siteAddressError && (
            <div
              className={styles.fieldHintError}
              data-testid="project-site-address-error"
              role="status"
            >
              {siteAddressError}
            </div>
          )}

          {error && <div className={styles.error}>{error}</div>}

          <div className={styles.formActions}>
            <button type="button" className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="submit"
              className={styles.submitButton}
              disabled={!number || !title.trim() || !customer}
              data-testid="project-submit"
            >
              {STRINGS.ui.create}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
