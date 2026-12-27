/**
 * Create form for a new project. Owns its own field state plus the
 * number-preflight and idempotent-UUID machinery. Returns control via
 * onClose when the user cancels or a successful/conflict create lands.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { STRINGS } from '@/config/strings';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { useProjectNumberPreflight } from '@/hooks/useProjectNumberPreflight';
import { useProjectManagementStore } from '@/state/projectManagementStore';
import { LockFieldset } from '../common/LockFieldset';
import { MenuBackdrop } from '../common/MenuBackdrop';
import { ignoreEnter } from '../utils/ignoreEnter';
import { ProjectNumberVerdict } from './ProjectNumberVerdict';
import { SiteAddressGroup, type SiteAddressGroupHandle } from './SiteAddressGroup';
import styles from './Management.module.css';

interface Props {
  onClose: () => void;
}

export function ProjectCreateForm({ onClose }: Props) {
  const fieldId = useId();
  const customers = useProjectManagementStore((s) => s.customers);
  const fetchCustomers = useProjectManagementStore((s) => s.fetchCustomers);
  const createProject = useProjectManagementStore((s) => s.createProject);
  const error = useProjectManagementStore((s) => s.error);
  const clearError = useProjectManagementStore((s) => s.clearError);

  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [siteAddressChanged, setSiteAddressChanged] = useState(false);
  const [customerDropdownOpen, setCustomerDropdownOpen] = useState(false);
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

  const numberPreflight = useProjectNumberPreflight();

  // On each opening: a customer may have been created since the last one.
  useEffect(() => {
    void fetchCustomers();
  }, [fetchCustomers]);

  const handleCreate = async () => {
    if (!number.trim() || !title.trim() || !customerId) return;

    // AC-485: all-or-none on the Baustelle group. `read()` distinguishes
    // a valid value (null OR full triple) from a partial fill; partial
    // blocks submit and surfaces the German validation hint.
    const siteResult = siteAddressRef.current?.read() ?? { kind: 'valid', value: null };
    if (siteResult.kind === 'partial') {
      setSiteAddressError(STRINGS.projects.siteAddressPartial);
      return;
    }
    setSiteAddressError(null);

    const outcome = await run(() =>
      createProject({
        id: createIdRef.current,
        number: number.trim(),
        title: title.trim(),
        customerId,
        siteAddress: siteResult.value,
      }),
    );

    if (outcome?.status === 'ok' || outcome?.status === 'conflict') {
      onClose();
    }
  };

  const { askFirst } = useUnsavedInput([number, title, customerId, siteAddressChanged], {
    saving: inFlight,
  });
  const close = whenIdle(
    askFirst(() => {
      // Cancelling dismisses a failed attempt; the list must not show it.
      clearError();
      onClose();
    }),
  );

  useEscapeKey(close);

  const customerListOpen = customerDropdownOpen && !inFlight;
  useEscapeKey(() => setCustomerDropdownOpen(false), customerListOpen);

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
              value={number}
              onChange={(e) => {
                setNumber(e.target.value);
                // The verdict re-runs on the next blur.
                numberPreflight.reset();
              }}
              onBlur={() => void numberPreflight.check(number)}
              data-testid="project-number-input"
              autoFocus
            />
            <ProjectNumberVerdict status={numberPreflight.status} number={number.trim()} />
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
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-customer`}>
              {STRINGS.ui.customer} *
            </label>
            <div className={styles.selectWrapper} data-testid="project-customer-select">
              <input
                id={`${fieldId}-customer`}
                className={styles.formInput}
                value={customerId ? (customers.find((c) => c.id === customerId)?.name ?? '') : ''}
                readOnly
                onKeyDown={ignoreEnter}
                onClick={() => setCustomerDropdownOpen(!customerDropdownOpen)}
                placeholder={STRINGS.ui.search}
              />
              {customerListOpen && (
                <>
                  <MenuBackdrop onClose={() => setCustomerDropdownOpen(false)} />
                  <div className={styles.selectDropdown} data-testid="project-customer-options">
                    {customers.map((c) => (
                      <div
                        key={c.id}
                        className={styles.selectOption}
                        onClick={() => {
                          setCustomerId(c.id);
                          setCustomerDropdownOpen(false);
                        }}
                      >
                        {c.name}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>

          <SiteAddressGroup
            initial={null}
            customerAddress={customers.find((c) => c.id === customerId)?.address ?? null}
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
              disabled={!number.trim() || !title.trim() || !customerId}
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
