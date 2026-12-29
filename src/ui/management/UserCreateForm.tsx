/**
 * Create form for a new user. Owns username, display name, password,
 * password confirmation, and role selection.
 */

import { useId, useState } from 'react';
import { useUserStore } from '@/state/userStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { takeError, useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { STRINGS } from '@/config/strings';
import { LockFieldset } from '../common/LockFieldset';
import styles from './Management.module.css';

const AVAILABLE_ROLES = Object.keys(STRINGS.roles);

interface Props {
  onClose: () => void;
}

export function UserCreateForm({ onClose }: Props) {
  const fieldId = useId();
  const createUser = useUserStore((s) => s.createUser);
  const error = useUserStore((s) => s.error);

  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const { inFlight, run, whenIdle } = useInFlight();

  const passwordsMatch = password === passwordConfirm;

  const toggleRole = (role: string) => {
    setSelectedRoles((prev) =>
      prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role],
    );
  };

  const canSubmit =
    username.trim().length > 0 &&
    displayName.trim().length > 0 &&
    password.trim().length > 0 &&
    passwordsMatch &&
    selectedRoles.length > 0;

  const handleCreate = async () => {
    if (!canSubmit) return;

    const trimmedEmail = email.trim();
    const ok = await run(
      () =>
        createUser({
          username: username.trim(),
          displayName: displayName.trim(),
          password,
          roles: selectedRoles,
          email: trimmedEmail ? trimmedEmail : null,
        }),
      () => takeError(useUserStore),
    );
    if (ok) onClose();
  };

  const { askFirst } = useUnsavedInput(
    [username, displayName, email, password, passwordConfirm, [...selectedRoles].sort()],
    { saving: inFlight },
  );
  const close = whenIdle(askFirst(onClose));

  useEscapeKey(close);

  return (
    <div className={styles.formOverlay}>
      <form
        className={styles.formPanel}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleCreate();
        }}
      >
        <LockFieldset locked={inFlight}>
          <h2 className={styles.formTitle}>
            {STRINGS.entities.user} {STRINGS.ui.create}
          </h2>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-username`}>
              {STRINGS.ui.username} *
            </label>
            <input
              id={`${fieldId}-username`}
              className={styles.formInput}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              data-testid="user-username-input"
              autoFocus
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-displayName`}>
              {STRINGS.ui.displayName} *
            </label>
            <input
              id={`${fieldId}-displayName`}
              className={styles.formInput}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              data-testid="user-displayname-input"
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-email`}>
              {STRINGS.ui.email}
            </label>
            <input
              id={`${fieldId}-email`}
              className={styles.formInput}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              data-testid="user-email-input"
              autoComplete="email"
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-password`}>
              {STRINGS.auth.password} *
            </label>
            <input
              id={`${fieldId}-password`}
              className={styles.formInput}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              data-testid="user-password-input"
            />
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-confirm`}>
              {STRINGS.password.confirm} *
            </label>
            <input
              id={`${fieldId}-confirm`}
              className={styles.formInput}
              type="password"
              value={passwordConfirm}
              onChange={(e) => setPasswordConfirm(e.target.value)}
              data-testid="user-password-confirm-input"
            />
            {password && passwordConfirm && !passwordsMatch && (
              <div className={styles.error}>{STRINGS.password.mismatch}</div>
            )}
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>{STRINGS.ui.roles} *</label>
            <div className={styles.checkboxGroup}>
              {AVAILABLE_ROLES.map((role) => (
                <label key={role} className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={selectedRoles.includes(role)}
                    onChange={() => toggleRole(role)}
                    data-testid={`user-role-${role}`}
                  />
                  {STRINGS.roles[role]}
                </label>
              ))}
            </div>
          </div>

          {error && <div className={styles.error}>{error}</div>}

          <div className={styles.formActions}>
            <button type="button" className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.cancel}
            </button>
            <button
              type="submit"
              className={styles.submitButton}
              disabled={!canSubmit}
              data-testid="user-submit"
            >
              {STRINGS.ui.create}
            </button>
          </div>
        </LockFieldset>
      </form>
    </div>
  );
}
