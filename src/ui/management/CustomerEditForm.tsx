/**
 * Edit form for an existing customer. Owns its own field state,
 * initialized from the passed-in customer.
 */

import { useState } from 'react';
import { useCustomerStore } from '@/state/customerStore';
import { usePermission } from '@/hooks/usePermission';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useFormValues } from '@/hooks/useFormValues';
import { takeError, useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { STRINGS } from '@/config/strings';
import type { Customer } from '@/domain/types';
import { readAddressDraft } from '@/domain/address';
import { LockFieldset } from '../common/LockFieldset';
import { CustomerFields } from './CustomerCreateForm';
import { CustomerField } from './CustomerField';
import styles from './Management.module.css';

interface Props {
  customer: Customer;
  onClose: () => void;
}

/** The fields of the form. */
const valuesOf = ({ name, phone, email, address, ustId, notes }: Customer) => ({
  name,
  phone: phone ?? '',
  email: email ?? '',
  street: address?.street ?? '',
  zip: address?.zip ?? '',
  city: address?.city ?? '',
  ustId: ustId ?? '',
  notes: notes ?? '',
});

export function CustomerEditForm({ customer, onClose }: Props) {
  const updateCustomer = useCustomerStore((s) => s.updateCustomer);
  const error = useCustomerStore((s) => s.error);
  const canWrite = usePermission('customer:write');

  // The customer as the form opened, whose version the save sends; replaced
  // only by the refetch after a stale write (AC-379).
  const [loaded, setLoaded] = useState(customer);
  const { values, stored, setValue, storedHint } = useFormValues(valuesOf(loaded), loaded.version);
  const { name, phone, email, street, zip, city, ustId, notes } = values;
  const [addressError, setAddressError] = useState<string | null>(null);
  const { inFlight, run, whenIdle } = useInFlight();

  const { askFirst } = useUnsavedInput(values, { stored, saving: inFlight });

  const handleUpdate = async () => {
    if (!name.trim()) return;

    const addressDraft = readAddressDraft(street, zip, city);
    if (addressDraft.kind === 'partial') {
      setAddressError(STRINGS.customers.addressPartial);
      return;
    }
    setAddressError(null);

    const outcome = await run(
      () =>
        updateCustomer(loaded.id, loaded.version, {
          name: name.trim(),
          phone: phone.trim() || null,
          email: email.trim() || null,
          address: addressDraft.value,
          ustId: ustId.trim() || null,
          notes: notes.trim() || null,
        }),
      () => takeError(useCustomerStore),
    );

    if (outcome?.status === 'ok') {
      onClose();
    } else if (outcome?.status === 'conflict') {
      setLoaded(outcome.customer);
    }
  };

  const close = whenIdle(askFirst(onClose));

  useEscapeKey(close);

  return (
    <div className={styles.formOverlay}>
      <form
        className={`${styles.formPanel} ${styles.formPanelTall}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!canWrite) return;
          void handleUpdate();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={styles.formTitle}>
            {STRINGS.entities.customer} {canWrite ? STRINGS.ui.edit : STRINGS.ui.viewDetails}
          </h2>

          <div className={styles.formFields}>
            <CustomerField
              label={`${STRINGS.ui.name} *`}
              value={name}
              onChange={(v) => setValue('name', v)}
              storedHint={storedHint('name')}
              disabled={!canWrite}
              testId="customer-name-input"
              autoFocus
            />

            <CustomerFields
              street={street}
              setStreet={(v) => setValue('street', v)}
              zip={zip}
              setZip={(v) => setValue('zip', v)}
              city={city}
              setCity={(v) => setValue('city', v)}
              phone={phone}
              setPhone={(v) => setValue('phone', v)}
              email={email}
              setEmail={(v) => setValue('email', v)}
              ustId={ustId}
              setUstId={(v) => setValue('ustId', v)}
              notes={notes}
              setNotes={(v) => setValue('notes', v)}
              addressError={addressError}
              storedHint={storedHint}
              disabled={!canWrite}
            />
          </div>

          {error && <div className={styles.error}>{error}</div>}

          <div className={styles.formActions}>
            <button type="button" className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            {canWrite && (
              <button
                type="submit"
                className={styles.submitButton}
                disabled={!name.trim()}
                data-testid="customer-save"
              >
                {STRINGS.ui.save}
              </button>
            )}
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
