/**
 * The customer field of the Create Project form and of `Kunde ändern`: typing
 * filters the existing customers, picking one hands it to the form. Text that
 * was typed but not picked never counts: leaving the field drops it (AC-892).
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { STRINGS } from '@/config/strings';
import type { Customer } from '@/domain/types';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useProjectManagementStore } from '@/state/projectManagementStore';
import { MenuBackdrop } from '../common/MenuBackdrop';
import styles from './Management.module.css';

interface Props {
  label: string;
  selected: { id: string; name: string } | null;
  onSelect: (customer: Customer) => void;
}

export function CustomerPicker({ label, selected, onSelect }: Props) {
  const id = useId();
  const customers = useProjectManagementStore((s) => s.customers);
  const loading = useProjectManagementStore((s) => s.customersLoading);
  const error = useProjectManagementStore((s) => s.customersError);
  const fetchCustomers = useProjectManagementStore((s) => s.fetchCustomers);

  // On each opening: a customer may have been created since the last one.
  useEffect(() => {
    void fetchCustomers();
  }, [fetchCustomers]);

  const [open, setOpen] = useState(false);
  /** What is being typed; null shows the picked customer. */
  const [text, setText] = useState<string | null>(null);
  /** The option the arrow keys are on; -1 before the first press. */
  const [active, setActive] = useState(-1);

  const query = (text ?? '').trim().toLowerCase();
  const offered = customers.filter((c) => c.name.toLowerCase().includes(query));
  // A failed load has nothing to offer; its message shows below the field.
  const listOpen = open && !(error && customers.length === 0);

  const show = () => {
    setOpen(true);
    setActive(-1);
  };
  const close = () => {
    setOpen(false);
    setText(null);
  };
  const pick = (customer: Customer) => {
    onSelect(customer);
    close();
  };

  useEscapeKey(close, listOpen);

  const activeRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      // Never submits the form around it (#1456).
      e.preventDefault();
      const customer = listOpen ? offered[active] : undefined;
      if (customer) pick(customer);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!listOpen) show();
      else if (e.key === 'ArrowDown') setActive(Math.min(active + 1, offered.length - 1));
      else setActive(Math.max(active - 1, 0));
    }
  };

  const optionId = (customer: Customer) => `${id}-${customer.id}`;
  const activeCustomer = listOpen ? offered[active] : undefined;

  return (
    <div className={styles.formGroup}>
      <label className={styles.formLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.selectWrapper} data-testid="project-customer-select">
        <input
          id={id}
          className={styles.formInput}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={`${id}-list`}
          aria-activedescendant={activeCustomer && optionId(activeCustomer)}
          autoComplete="off"
          value={text ?? selected?.name ?? ''}
          placeholder={STRINGS.ui.search}
          onClick={(e) => {
            if (!listOpen) show();
            // Typing then replaces the name shown.
            if (text === null) e.currentTarget.select();
          }}
          onChange={(e) => {
            setText(e.target.value);
            show();
          }}
          onKeyDown={handleKeyDown}
          onBlur={close}
        />
        {listOpen && (
          <>
            <MenuBackdrop onClose={close} />
            <ul
              id={`${id}-list`}
              role="listbox"
              aria-label={label}
              className={styles.selectDropdown}
              data-testid="project-customer-options"
              // Keeps the focus in the field, whose loss would close the list.
              onMouseDown={(e) => e.preventDefault()}
            >
              {offered.map((c) => (
                <li
                  key={c.id}
                  id={optionId(c)}
                  ref={c === activeCustomer ? activeRef : undefined}
                  role="option"
                  aria-selected={c === activeCustomer}
                  className={styles.selectOption}
                  onClick={() => pick(c)}
                >
                  {c.name}
                  {c.address && (
                    <div className={styles.selectOptionSecondary}>
                      {c.address.street}, {c.address.zip} {c.address.city}
                    </div>
                  )}
                </li>
              ))}
              {offered.length === 0 && (
                <li role="presentation" className={styles.selectEmpty}>
                  {loading ? STRINGS.ui.loading : STRINGS.ui.noResults}
                </li>
              )}
            </ul>
          </>
        )}
      </div>
      {error && <div className={styles.fieldHintError}>{error}</div>}
    </div>
  );
}
