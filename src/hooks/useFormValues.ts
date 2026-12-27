/**
 * The values of a form that edits a stored record. A newer version of the
 * record replaces the values the user has not changed; one they changed keeps
 * their entry, and `storedInstead` tells what is stored (AC-379).
 */

import { useId, useState } from 'react';
import type { Address } from '@/domain/types';

/** One field to the user: parts of two addresses would make one nobody entered. */
const ADDRESS = ['street', 'zip', 'city'] as const;
const partsOf = <K extends PropertyKey>(key: K) =>
  (ADDRESS as readonly PropertyKey[]).includes(key) ? ADDRESS : [key];

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : JSON.stringify(value));

/** The text to show below a field; without one, the hint of another field describes it too. */
export interface StoredHint {
  id: string;
  text?: string;
}

/** @param loaded the values of the record in `version`, read when that changes */
export function useFormValues<T extends Address>(loaded: T, version: number | null) {
  const hintId = useId();
  const [form, setForm] = useState({
    version,
    values: loaded,
    stored: loaded,
    changedElsewhere: [] as (keyof T)[],
  });

  const same = (key: keyof T, a: T, b: T) =>
    (partsOf(key) as (keyof T)[]).every((part) => text(a[part]) === text(b[part]));

  let { values, stored, changedElsewhere } = form;
  if (version !== form.version) {
    const kept = (Object.keys(loaded) as (keyof T)[]).filter(
      (key) => !same(key, values, stored) && !same(key, values, loaded),
    );
    changedElsewhere = kept.filter(
      (key) => changedElsewhere.includes(key) || !same(key, stored, loaded),
    );
    values = { ...loaded };
    for (const key of kept) values[key] = form.values[key];
    stored = loaded;
    setForm({ version, values, stored, changedElsewhere });
  }

  /** The stored value of a field that another user changed too, while the entry differs. */
  const storedInstead = <K extends keyof T>(key: K): T[K] | undefined =>
    changedElsewhere.includes(key) && !same(key, values, stored) ? stored[key] : undefined;

  return {
    values,
    stored,
    setValue: <K extends keyof T>(key: K, value: T[K]) =>
      setForm((now) => ({ ...now, values: { ...now.values, [key]: value } })),
    storedInstead,
    /** `storedInstead` for `StoredHint`. The address has one hint, below the city. */
    storedHint: (key: keyof T): StoredHint | undefined => {
      const instead = storedInstead(key);
      if (instead === undefined) return undefined;
      if (partsOf(key) !== ADDRESS)
        return { id: `${hintId}-${String(key)}`, text: String(instead) };
      const { street, zip, city } = stored;
      const address = [street, `${zip} ${city}`.trim()].filter(Boolean).join(', ');
      return { id: `${hintId}-address`, text: key === 'city' ? address : undefined };
    },
  };
}
