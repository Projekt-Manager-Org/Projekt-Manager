/**
 * Create form for a new customer. Owns its own field state plus the
 * duplicate-name autocomplete and idempotent-UUID machinery.
 *
 * A second customer of the same name is allowed, but the user must
 * confirm it (AC-865, `confirmNewCustomerName`).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { useCustomerStore } from '@/state/customerStore';
import { confirmNewCustomerName } from '@/state/duplicateCustomer';
import { confirmDiscard } from '@/state/unsavedInput';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { STRINGS } from '@/config/strings';
import type { Customer } from '@/domain/types';
import { readAddressDraft } from '@/domain/address';
import { LockFieldset } from '../common/LockFieldset';
import { MenuBackdrop } from '../common/MenuBackdrop';
import styles from './Management.module.css';

const AUTOCOMPLETE_DEBOUNCE_MS = 300;

interface Props {
  onClose: () => void;
  onSelectExisting: (customer: Customer) => void;
}

export function CustomerCreateForm({ onClose, onSelectExisting }: Props) {
  const fieldId = useId();
  const searchCustomers = useCustomerStore((s) => s.searchCustomers);
  const createCustomer = useCustomerStore((s) => s.createCustomer);
  const error = useCustomerStore((s) => s.error);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [street, setStreet] = useState('');
  const [zip, setZip] = useState('');
  const [city, setCity] = useState('');
  const [ustId, setUstId] = useState('');
  const [notes, setNotes] = useState('');
  const [addressError, setAddressError] = useState<string | null>(null);
  const [nameCheckError, setNameCheckError] = useState<string | null>(null);
  const { inFlight, run, whenIdle } = useInFlight();

  // Client-supplied UUID for idempotent create. Stable across re-renders
  // so a retry after a transient failure replays rather than duplicating.
  const createIdRef = useRef<string>(crypto.randomUUID());

  const [matches, setMatches] = useState<Customer[]>([]);
  const [matchDropdownOpen, setMatchDropdownOpen] = useState(false);
  // Monotonic request id — a slow fetch must not commit its results if
  // the user has since typed and kicked off a newer fetch.
  const searchRequestIdRef = useRef(0);

  // Debounced duplicate-name search. Empty name is handled via derivation
  // (effectiveMatches below) — setting state synchronously inside this
  // effect body is what React 19's set-state-in-effect rule rejects.
  useEffect(() => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const timer = setTimeout(async () => {
      const myReq = ++searchRequestIdRef.current;
      const results = await searchCustomers(trimmed);
      if (myReq !== searchRequestIdRef.current) return;
      setMatches(results);
      if (results.length > 0) setMatchDropdownOpen(true);
    }, AUTOCOMPLETE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [name, searchCustomers]);

  // Suppress stale matches and dropdown when the name field is empty —
  // derivation instead of resetting state synchronously in an effect.
  const effectiveMatches = name.trim() ? matches : [];
  // Picking a match closes this form — not while its create is in flight.
  const effectiveDropdownOpen = matchDropdownOpen && effectiveMatches.length > 0 && !inFlight;

  const handleCreate = async () => {
    if (!name.trim()) return;

    const addressDraft = readAddressDraft(street, zip, city);
    if (addressDraft.kind === 'partial') {
      setAddressError(STRINGS.customers.addressPartial);
      return;
    }
    setAddressError(null);
    setNameCheckError(null);

    // The lock spans the duplicate-name confirmation: the confirm store
    // does not block the form behind it, and a second confirmation would
    // preempt the first (resolving it `false`), discarding that submit.
    await run(async () => {
      const check = await confirmNewCustomerName(name, createIdRef.current);
      if (!check.proceed) {
        setNameCheckError(check.error);
        return;
      }

      const outcome = await createCustomer({
        id: createIdRef.current,
        name: name.trim(),
        phone: phone.trim() || null,
        email: email.trim() || null,
        address: addressDraft.value,
        ustId: ustId.trim() || null,
        notes: notes.trim() || null,
      });

      if (outcome.status === 'ok' || outcome.status === 'conflict') {
        // Conflict path: the backing row already exists with different data.
        // The form instance is unrecoverable — close it. The store has
        // already refreshed the list and set its error message.
        onClose();
      }
    });
  };

  const { askFirst } = useUnsavedInput([name, phone, email, street, zip, city, ustId, notes], {
    saving: inFlight,
  });
  const close = whenIdle(askFirst(onClose));

  const pickMatch = async (customer: Customer) => {
    // A name alone was typed to find the customer (AC-877).
    const moreThanName = [phone, email, street, zip, city, ustId, notes].some((v) => v !== '');
    if (moreThanName && !(await confirmDiscard())) return;
    onSelectExisting(customer);
  };
  useEscapeKey(close);
  useEscapeKey(() => setMatchDropdownOpen(false), effectiveDropdownOpen);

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
            {STRINGS.entities.customer} {STRINGS.ui.create}
          </h2>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-name`}>
              {STRINGS.ui.name} *
            </label>
            <div className={styles.selectWrapper}>
              <input
                id={`${fieldId}-name`}
                className={styles.formInput}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setMatchDropdownOpen(true);
                }}
                onFocus={() => {
                  if (effectiveMatches.length > 0) setMatchDropdownOpen(true);
                }}
                onBlur={() => {
                  // Tab-away path: closes the dropdown when keyboard focus
                  // leaves the input. Mouse outside-click is handled by
                  // MenuBackdrop instead. The 150 ms delay allows a click
                  // on an option (which prevent-defaults its mousedown to
                  // suppress this blur) to commit even if the order of
                  // events flips on some browsers.
                  window.setTimeout(() => setMatchDropdownOpen(false), 150);
                }}
                data-testid="customer-name-input"
                autoFocus
                autoComplete="off"
              />
              {effectiveDropdownOpen && (
                <>
                  <MenuBackdrop onClose={() => setMatchDropdownOpen(false)} />
                  <div className={styles.selectDropdown} data-testid="customer-match-dropdown">
                    {effectiveMatches.map((c) => (
                      <div
                        key={c.id}
                        className={styles.selectOption}
                        onMouseDown={(e) => {
                          // Prevent the input's blur from firing before click.
                          e.preventDefault();
                        }}
                        onClick={() => void pickMatch(c)}
                        data-testid={`customer-match-${c.id}`}
                      >
                        {c.name}
                        {c.phone ? (
                          <span className={styles.selectOptionSecondary}> — {c.phone}</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>

          <CustomerFields
            street={street}
            setStreet={setStreet}
            zip={zip}
            setZip={setZip}
            city={city}
            setCity={setCity}
            phone={phone}
            setPhone={setPhone}
            email={email}
            setEmail={setEmail}
            ustId={ustId}
            setUstId={setUstId}
            notes={notes}
            setNotes={setNotes}
            addressError={addressError}
          />

          {(nameCheckError ?? error) && (
            <div className={styles.error}>{nameCheckError ?? error}</div>
          )}

          <div className={styles.formActions}>
            <button type="button" className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="submit"
              className={styles.submitButton}
              disabled={!name.trim()}
              data-testid="customer-submit"
            >
              {STRINGS.ui.create}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}

interface CustomerFieldsProps {
  street: string;
  setStreet: (v: string) => void;
  zip: string;
  setZip: (v: string) => void;
  city: string;
  setCity: (v: string) => void;
  phone: string;
  setPhone: (v: string) => void;
  email: string;
  setEmail: (v: string) => void;
  ustId: string;
  setUstId: (v: string) => void;
  notes: string;
  setNotes: (v: string) => void;
  addressError: string | null;
  /** Read-only view for a user without write permission. */
  disabled?: boolean;
}

export function CustomerFields(props: CustomerFieldsProps) {
  const fieldId = useId();
  return (
    <>
      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-street`}>
          {STRINGS.ui.street}
        </label>
        <input
          id={`${fieldId}-street`}
          className={styles.formInput}
          value={props.street}
          onChange={(e) => props.setStreet(e.target.value)}
          disabled={props.disabled}
          data-testid="customer-street-input"
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-zip`}>
          {STRINGS.ui.zip}
        </label>
        <input
          id={`${fieldId}-zip`}
          className={styles.formInput}
          value={props.zip}
          onChange={(e) => props.setZip(e.target.value)}
          disabled={props.disabled}
          data-testid="customer-zip-input"
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-city`}>
          {STRINGS.ui.city}
        </label>
        <input
          id={`${fieldId}-city`}
          className={styles.formInput}
          value={props.city}
          onChange={(e) => props.setCity(e.target.value)}
          disabled={props.disabled}
          data-testid="customer-city-input"
        />
      </div>

      {props.addressError && (
        <div className={styles.fieldHintError} data-testid="customer-address-error" role="status">
          {props.addressError}
        </div>
      )}

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-phone`}>
          {STRINGS.ui.phone}
        </label>
        <input
          id={`${fieldId}-phone`}
          className={styles.formInput}
          value={props.phone}
          onChange={(e) => props.setPhone(e.target.value)}
          disabled={props.disabled}
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-email`}>
          {STRINGS.ui.email}
        </label>
        <input
          id={`${fieldId}-email`}
          className={styles.formInput}
          value={props.email}
          onChange={(e) => props.setEmail(e.target.value)}
          disabled={props.disabled}
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-ustId`}>
          {STRINGS.companyProfile.ustId}
        </label>
        <input
          id={`${fieldId}-ustId`}
          className={styles.formInput}
          value={props.ustId}
          onChange={(e) => props.setUstId(e.target.value)}
          disabled={props.disabled}
          data-testid="customer-ustid-input"
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor={`${fieldId}-notes`}>
          {STRINGS.ui.notes}
        </label>
        <textarea
          id={`${fieldId}-notes`}
          className={styles.formTextarea}
          value={props.notes}
          onChange={(e) => props.setNotes(e.target.value)}
          disabled={props.disabled}
          data-testid="customer-notes-input"
        />
      </div>
    </>
  );
}
