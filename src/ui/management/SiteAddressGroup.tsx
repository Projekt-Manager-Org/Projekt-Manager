/**
 * Baustelle (site-address) form group used by both the project Create
 * form and the project Detail page edit surface. Rules: AC-483, AC-484,
 * AC-485, AC-816, AC-488 and AC-510 (verification.md §15.12).
 *
 * Owns its own draft state — toggle + street/zip/city — and never
 * dispatches a request as a side-effect of a toggle or input change.
 * The parent reads the draft via {@link SiteAddressGroupHandle} and
 * builds the submit body; commit is the parent's call.
 *
 * Toggle behavior (AC-816, AC-488; the discard on OFF → ON and the
 * preview of the customer's address are this component's choices, not
 * a contract):
 *   - ON  : inputs disabled and visually muted; their displayed values
 *           mirror `customerAddress` so the operator can see which
 *           address the project will inherit. The submit body's
 *           `siteAddress` is `null` regardless of what is shown.
 *   - OFF : inputs enabled and bound to the operator's draft; submit
 *           body's `siteAddress` is `{ street, zip, city }`. Switching
 *           back to ON discards the typed values without dispatching
 *           anything.
 */

import { useEffect, useImperativeHandle, useState, type Ref } from 'react';
import { STRINGS } from '@/config/strings';
import type { Address } from '@/domain/types';
import styles from './Management.module.css';

/**
 * Tagged outcome of {@link SiteAddressGroupHandle.read}.
 *
 * - `valid` carries the request-body value the parent should submit:
 *     - toggle ON                     → `value: null`
 *     - toggle OFF + all three filled → `value: { street, zip, city }` (trimmed)
 * - `partial` is the AC-485 form-error case: toggle is OFF and exactly
 *   one or two of street/zip/city are populated (whitespace-only counts
 *   as empty). The parent surfaces `STRINGS.projects.siteAddressPartial`
 *   and refuses to dispatch.
 *
 * The "toggle OFF, all three blank" axis is unreachable by spec — the
 * toggle ON arm is the canonical "site at customer billing address"
 * submission. If a user manages it anyway, we treat it as `partial`
 * rather than silently coercing to null; the user must use the toggle
 * to express that intent.
 */
export type SiteAddressDraftReadResult =
  { kind: 'valid'; value: Address | null } | { kind: 'partial' };

export interface SiteAddressGroupHandle {
  read: () => SiteAddressDraftReadResult;
}

interface Props {
  /**
   * Initial value seeded into the draft. `null` → toggle ON, inputs
   * disabled and showing the customer's address. Non-null → toggle
   * OFF, inputs pre-filled with the stored value. Used for both the
   * create branch (always `null`), the edit branch (reflects the
   * loaded `project.siteAddress`) and the email intake, where a part
   * the email lacks is `null` and shown empty.
   */
  initial: { [Part in keyof Address]: string | null } | null;
  /**
   * Customer's billing address, used as the visual fill for the
   * disabled inputs when the toggle is ON. `null` (or absent) keeps
   * the inputs empty — e.g. before the operator has picked a customer
   * on the create form, or for a customer with no stored address.
   * Reactive: changing this prop updates the displayed values while
   * the toggle remains ON.
   */
  customerAddress?: Address | null;
  /** Imperative handle so parent reads the draft at submit time. */
  handleRef?: Ref<SiteAddressGroupHandle>;
  /** Told whether the draft differs from the one the group opened with. */
  onChanged?: (changed: boolean) => void;
}

export function SiteAddressGroup({ initial, customerAddress = null, handleRef, onChanged }: Props) {
  // Initial toggle state derives from the seed: null ↔ ON.
  const [identical, setIdentical] = useState<boolean>(initial === null);
  // Inputs always carry the most recent typed value, even when the
  // toggle is ON (and the inputs are visually disabled). Switching
  // OFF → ON discards those values.
  const [street, setStreet] = useState<string>(initial?.street ?? '');
  const [zip, setZip] = useState<string>(initial?.zip ?? '');
  const [city, setCity] = useState<string>(initial?.city ?? '');

  const draft = JSON.stringify([identical, street, zip, city]);
  const [openedWith] = useState(draft);
  const changed = draft !== openedWith;
  useEffect(() => onChanged?.(changed), [onChanged, changed]);

  useImperativeHandle(
    handleRef,
    () => ({
      read: (): SiteAddressDraftReadResult => {
        if (identical) return { kind: 'valid', value: null };
        const s = street.trim();
        const z = zip.trim();
        const c = city.trim();
        const filledCount = [s, z, c].filter((v) => v.length > 0).length;
        // All three filled → valid triple. All three blank or exactly
        // 1–2 filled → partial (the all-blank-OFF case is unreachable
        // by spec; routing it through `partial` forces the user to use
        // the toggle to express "site = customer address" intent).
        if (filledCount === 3) return { kind: 'valid', value: { street: s, zip: z, city: c } };
        return { kind: 'partial' };
      },
    }),
    [identical, street, zip, city],
  );

  // While the toggle is ON, the disabled inputs display the customer's
  // address as a read-only preview of what the project will inherit.
  // The underlying draft state is untouched so OFF reverts to whatever
  // the operator had typed (or empty after the OFF→ON wipe).
  const displayedStreet = identical ? (customerAddress?.street ?? '') : street;
  const displayedZip = identical ? (customerAddress?.zip ?? '') : zip;
  const displayedCity = identical ? (customerAddress?.city ?? '') : city;

  return (
    <fieldset className={styles.formGroup}>
      <legend className={styles.formLabel}>{STRINGS.projects.siteAddressLabel}</legend>

      <label className={styles.checkboxLabel}>
        <input
          type="checkbox"
          checked={identical}
          onChange={(e) => {
            const next = e.target.checked;
            setIdentical(next);
            // OFF → ON discards typed values. Clearing
            // here keeps the next OFF flip visibly empty without a
            // separate "have I been here before?" piece of state.
            if (next) {
              setStreet('');
              setZip('');
              setCity('');
            }
          }}
        />
        {STRINGS.projects.siteAddressIdenticalToggle}
      </label>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor="project-site-street-input">
          {STRINGS.ui.street}
        </label>
        <input
          id="project-site-street-input"
          className={styles.formInput}
          value={displayedStreet}
          onChange={(e) => setStreet(e.target.value)}
          disabled={identical}
          data-testid="project-site-street-input"
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor="project-site-zip-input">
          {STRINGS.ui.zip}
        </label>
        <input
          id="project-site-zip-input"
          className={styles.formInput}
          value={displayedZip}
          onChange={(e) => setZip(e.target.value)}
          disabled={identical}
          data-testid="project-site-zip-input"
        />
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel} htmlFor="project-site-city-input">
          {STRINGS.ui.city}
        </label>
        <input
          id="project-site-city-input"
          className={styles.formInput}
          value={displayedCity}
          onChange={(e) => setCity(e.target.value)}
          disabled={identical}
          data-testid="project-site-city-input"
        />
      </div>
    </fieldset>
  );
}
