/**
 * Company-profile section on the Rechnungen view (ui/invoices.md §8.16.4,
 * ADR-0026).
 *
 * Argumented C-SIZE exception (review/conventions-code.md §C-SIZE,
 * 200 LOC guideline): this file is ~390 LOC. It hosts one cohesive
 * mutation surface — the section's permission gate + fetch-error
 * fallback, the form's owner-vs-read-only field rendering with
 * client-side validation, and the `LabeledInput` atom the form
 * repeats per field. The atom could extract to a sibling file; the
 * section + form are one round-trip and one state owner, so further
 * splitting would scatter responsibility.
 *
 * Owner-only mutation surface — every authenticated role sees the
 * section as a read-only summary so the values invoices will snapshot
 * are visible. The owner-vs-read-only gate is by ROLE (the server
 * folds the invariant into a role check, not a permission key —
 * api.md §14.3).
 *
 * Client-side required-field validation is a UX affordance only; the
 * server re-validates and remains authoritative (AC-723).
 *
 * The company logo is NOT part of this form: it is a deploy-time
 * branding asset (`BRANDING.mark.logo`, ADR-0001), not per-installation
 * business data. See issue #189.
 */

import { useEffect, useState, type ChangeEvent } from 'react';
import { STRINGS } from '@/config/strings';
import { useFormValues, type StoredHint as Hint } from '@/hooks/useFormValues';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { useAuthStore } from '@/state/authStore';
import {
  useCompanyProfileStore,
  type CompanyProfileSavePayload,
} from '@/state/companyProfileStore';
import { TAX_MODES, labelForTaxMode, type CompanyProfile, type TaxMode } from '@/domain/invoice';
import { StoredHint } from '@/ui/common/StoredHint';
import styles from './CompanyProfileSection.module.css';

interface FormValues {
  companyName: string;
  street: string;
  zip: string;
  city: string;
  taxId: string;
  ustId: string;
  iban: string;
  accentColor: string;
  footerText: string;
  defaultTaxMode: TaxMode;
}

/**
 * Mirrors the server-side regex on
 * `src/server/routes/company-profile.ts` — `^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$`.
 * Empty string is valid (the column is nullable). Keeps the UX hint and
 * the wire contract pinned together; any future widening on the server
 * must update this constant.
 */
const ACCENT_COLOR_PATTERN = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;

function isValidAccentColor(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  return ACCENT_COLOR_PATTERN.test(trimmed);
}

interface FieldSpec {
  key: keyof FormValues;
  label: string;
  required: boolean;
  full?: boolean;
}

/**
 * Text inputs in render order. The single source of each field's rule:
 * the `*`, the inline message and the submit short-circuit all derive
 * from it, so they cannot disagree.
 */
const FIELDS: FieldSpec[] = [
  { key: 'companyName', label: STRINGS.companyProfile.companyName, required: true, full: true },
  { key: 'street', label: STRINGS.companyProfile.street, required: true },
  { key: 'zip', label: STRINGS.companyProfile.zip, required: true },
  { key: 'city', label: STRINGS.companyProfile.city, required: true, full: true },
  { key: 'taxId', label: STRINGS.companyProfile.taxId, required: true },
  { key: 'ustId', label: STRINGS.companyProfile.ustId, required: true },
  { key: 'iban', label: STRINGS.companyProfile.iban, required: false },
  { key: 'accentColor', label: STRINGS.companyProfile.accentColor, required: false },
];

function fieldError(f: FieldSpec, values: FormValues): string | null {
  if (f.required && !values[f.key].trim()) return STRINGS.companyProfile.requiredField(f.label);
  if (f.key === 'accentColor' && !isValidAccentColor(values.accentColor)) {
    return STRINGS.companyProfile.accentColorInvalid;
  }
  return null;
}

/**
 * Key of the first field (render order) that fails its rule, or `null`
 * when everything is valid. The submit path uses this to focus the
 * offending input directly — DOM-querying `aria-invalid="true"`
 * immediately after `setShowErrors(true)` would miss the update because
 * React has not yet committed the new attribute.
 */
function firstInvalidFieldKey(values: FormValues): keyof FormValues | null {
  return FIELDS.find((f) => fieldError(f, values) !== null)?.key ?? null;
}

function profileToFormValues(profile: CompanyProfile): FormValues {
  return {
    companyName: profile.companyName,
    street: profile.address.street,
    zip: profile.address.zip,
    city: profile.address.city,
    taxId: profile.taxId,
    ustId: profile.ustId ?? '',
    iban: profile.iban ?? '',
    accentColor: profile.accentColor ?? '',
    footerText: profile.footerText ?? '',
    defaultTaxMode: profile.defaultTaxMode,
  };
}

export function CompanyProfileSection() {
  const data = useCompanyProfileStore((s) => s.data);
  const fetchError = useCompanyProfileStore((s) => s.fetchError);
  const fetchProfile = useCompanyProfileStore((s) => s.fetch);
  const clearSaveError = useCompanyProfileStore((s) => s.clearSaveError);

  useEffect(() => {
    void fetchProfile();
  }, [fetchProfile]);

  // Drop the stale save-error on unmount so navigating away and
  // returning to Firmendaten does not resurrect last attempt's red
  // banner. The error lives in the Zustand store (cross-mount) so it is
  // cleared explicitly.
  useEffect(() => () => clearSaveError(), [clearSaveError]);

  // Mount the form only once the server snapshot has arrived.
  //
  // Until then, surface the fetch error explicitly. The form is the only
  // place `saveError` is rendered, so a failed initial GET would
  // otherwise hide the diagnostic behind an empty section. The retry
  // button re-dispatches `fetch()` so the user can recover without a
  // full page reload.
  // The host (InvoiceListView's `<details>`) provides the heading via
  // its `<summary>`; the section renders only the description + form.
  if (!data) {
    return (
      <section className={styles.section}>
        <p className={styles.description}>{STRINGS.companyProfile.description}</p>
        {fetchError && (
          <div className={styles.fetchError} role="alert" data-testid="company-profile-fetch-error">
            <span className={styles.fetchErrorHeading}>
              {STRINGS.companyProfile.fetchErrorHeading}
            </span>
            <span>{fetchError}</span>
            <button
              type="button"
              className={styles.fetchErrorRetry}
              onClick={() => void fetchProfile()}
              data-testid="company-profile-fetch-retry"
            >
              {STRINGS.companyProfile.fetchRetry}
            </button>
          </div>
        )}
      </section>
    );
  }

  return <CompanyProfileForm profile={data} />;
}

function CompanyProfileForm({ profile }: { profile: CompanyProfile }) {
  const authUser = useAuthStore((s) => s.authUser);
  const saveError = useCompanyProfileStore((s) => s.saveError);
  const saveProfile = useCompanyProfileStore((s) => s.save);

  const isOwner = (authUser?.roles ?? []).includes('owner');

  const { values, stored, setValue, storedHint } = useFormValues(
    profileToFormValues(profile),
    profile.version,
  );
  const { inFlight, run } = useInFlight();
  useUnsavedInput(values, { stored, saving: inFlight });
  // Show validation errors after a submit attempt — keeps the form
  // quiet on first paint while still surfacing field-level guidance
  // the moment the owner tries to save with an incomplete row. The server
  // refuses such a save regardless (AC-723).
  const [showErrors, setShowErrors] = useState(false);

  const setField = (key: keyof FormValues) => {
    return (e: ChangeEvent<HTMLInputElement>) => setValue(key, e.target.value);
  };

  const firstInvalid = firstInvalidFieldKey(values);

  const handleSubmit = async () => {
    if (!isOwner) return;
    if (firstInvalid !== null) {
      setShowErrors(true);
      // Focus + scroll the offending input so the error is obvious
      // rather than buried somewhere in the form. Looked up by id rather
      // than `aria-invalid` because the attribute is not yet committed
      // by the time the click handler returns (showErrors flips in the
      // next render).
      const node = document.getElementById(`company-profile-${firstInvalid}`);
      node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      (node as HTMLInputElement | null)?.focus();
      return;
    }
    setShowErrors(false);

    const payload: CompanyProfileSavePayload = {
      companyName: values.companyName.trim(),
      address: {
        street: values.street.trim(),
        zip: values.zip.trim(),
        city: values.city.trim(),
      },
      taxId: values.taxId.trim(),
      ustId: values.ustId.trim() || null,
      iban: values.iban.trim() || null,
      accentColor: values.accentColor.trim() || null,
      footerText: values.footerText.trim() || null,
      defaultTaxMode: values.defaultTaxMode,
    };
    await run(
      () => saveProfile(profile.version, payload),
      () => {
        const { saveError: message, clearSaveError } = useCompanyProfileStore.getState();
        clearSaveError();
        return message;
      },
    );
  };

  // For non-owner: inputs stay visible-but-frozen via `readOnly` so the
  // current values are legible (HTML `disabled` would gray them out and
  // the spec wants a "read-only summary"). The native <select> has no
  // readOnly attribute; use `disabled` there — values still render.
  const readOnly = !isOwner;

  return (
    <section className={styles.section}>
      <p className={styles.description}>{STRINGS.companyProfile.description}</p>

      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
        data-testid="company-profile-form"
      >
        {FIELDS.map((f) => (
          <LabeledInput
            key={f.key}
            fieldKey={f.key}
            label={f.label}
            required={f.required}
            full={f.full}
            value={values[f.key]}
            onChange={setField(f.key)}
            readOnly={readOnly}
            helperText={f.key === 'accentColor' ? STRINGS.companyProfile.accentColorHelper : null}
            inlineError={showErrors ? fieldError(f, values) : null}
            storedHint={storedHint(f.key)}
          />
        ))}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="company-profile-defaultTaxMode">
            {STRINGS.companyProfile.defaultTaxMode} *
          </label>
          <select
            id="company-profile-defaultTaxMode"
            className={styles.select}
            value={values.defaultTaxMode}
            onChange={(e) => setValue('defaultTaxMode', e.target.value as TaxMode)}
            disabled={readOnly}
            data-testid="company-profile-defaultTaxMode-select"
          >
            {TAX_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {labelForTaxMode(mode, {
                  standard: STRINGS.companyProfile.taxModeStandard,
                  reverseCharge: STRINGS.companyProfile.taxModeReverseCharge,
                })}
              </option>
            ))}
          </select>
        </div>

        <LabeledInput
          fieldKey="footerText"
          label={STRINGS.companyProfile.footerText}
          required={false}
          full
          value={values.footerText}
          onChange={setField('footerText')}
          readOnly={readOnly}
          helperText={STRINGS.companyProfile.footerTextHelper}
          inlineError={null}
          storedHint={storedHint('footerText')}
        />

        {saveError && (
          <div className={styles.error} role="alert">
            {saveError}
          </div>
        )}

        {isOwner && (
          <div className={styles.actions}>
            <button
              type="submit"
              className={styles.saveButton}
              disabled={inFlight}
              data-testid="company-profile-save"
            >
              {STRINGS.companyProfile.save}
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

interface LabeledInputProps {
  fieldKey: keyof FormValues;
  label: string;
  required: boolean;
  full?: boolean;
  value: string;
  onChange: (e: ChangeEvent<HTMLInputElement>) => void;
  readOnly: boolean;
  /** Always-visible explanatory text below the input. */
  helperText?: string | null;
  inlineError: string | null;
  /** What another user stored instead of the entry (AC-379). */
  storedHint: Hint | undefined;
}

function LabeledInput(props: LabeledInputProps) {
  const id = `company-profile-${props.fieldKey}`;
  const testId = `company-profile-${props.fieldKey}-input`;
  const errorTestId = `company-profile-${props.fieldKey}-error`;
  const helperId = `company-profile-${props.fieldKey}-helper`;
  const errorId = `company-profile-${props.fieldKey}-error-msg`;
  const invalid = props.inlineError !== null;
  // Pair helper, error and stored value with the input via aria-describedby
  // so screen readers announce the guidance alongside the field.
  const describedBy =
    [props.helperText ? helperId : null, invalid ? errorId : null, props.storedHint?.id]
      .filter(Boolean)
      .join(' ') || undefined;
  return (
    <div className={`${styles.field} ${props.full ? styles.fieldFull : ''}`}>
      <label className={styles.label} htmlFor={id}>
        {props.label}
        {props.required ? ' *' : ''}
      </label>
      <input
        id={id}
        className={`${styles.input} ${invalid ? styles.inputInvalid : ''}`}
        type="text"
        value={props.value}
        onChange={props.onChange}
        readOnly={props.readOnly}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        data-testid={testId}
      />
      {props.helperText && (
        <p id={helperId} className={styles.helperText}>
          {props.helperText}
        </p>
      )}
      {props.inlineError && (
        <p id={errorId} className={styles.fieldError} data-testid={errorTestId}>
          {props.inlineError}
        </p>
      )}
      <StoredHint hint={props.storedHint} />
    </div>
  );
}
