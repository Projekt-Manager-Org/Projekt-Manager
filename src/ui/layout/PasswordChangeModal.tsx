/**
 * "Passwort ändern" modal — self-service password change.
 *
 * Triggered from the user menu in the Header (spec §8.7.2).
 * Calls POST /api/auth/change-password (current + new + confirmation).
 */

import { useId, useState } from 'react';
import { changePassword } from '@/state/authStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { LockFieldset } from '@/ui/common/LockFieldset';
import { STRINGS } from '@/config/strings';
import styles from '../management/Management.module.css';

interface Props {
  onClose: () => void;
}

export function PasswordChangeModal({ onClose }: Props) {
  const fieldId = useId();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const { inFlight, run, whenIdle } = useInFlight();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const passwordsMatch = newPassword === confirmPassword;
  const canSubmit =
    currentPassword.trim() && newPassword.trim() && confirmPassword.trim() && passwordsMatch;

  const { askFirst } = useUnsavedInput([currentPassword, newPassword, confirmPassword], {
    saving: inFlight,
    // The header holds this dialog, and it stays on a view change.
    onDiscard: onClose,
  });
  const safeClose = whenIdle(askFirst(onClose));

  useEscapeKey(safeClose);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setError(null);

    const result = await run(
      () => changePassword(currentPassword, newPassword),
      (late) => (late.ok ? null : late.error.message),
    );
    if (!result) return; // refused, or this form was left
    if (!result.ok) {
      setError(result.error.message);
      return;
    }

    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setSuccess(true);
  };

  return (
    <div className={styles.formOverlay}>
      {success ? (
        <div className={styles.formPanel} role="dialog" aria-label={STRINGS.password.change}>
          <h2 className={styles.formTitle}>{STRINGS.password.change}</h2>
          <div className={styles.resultBox}>{STRINGS.password.changeSuccess}</div>
          <div className={styles.formActions}>
            <button
              type="button"
              className={styles.submitButton}
              onClick={onClose}
              data-testid="pw-change-done"
            >
              {STRINGS.ui.ok}
            </button>
          </div>
        </div>
      ) : (
        <form
          className={styles.formPanel}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <LockFieldset locked={inFlight}>
            <h2 className={styles.formTitle}>{STRINGS.password.change}</h2>

            <div className={styles.formGroup}>
              <label className={styles.formLabel} htmlFor={`${fieldId}-currentPassword`}>
                {STRINGS.password.currentPassword} *
              </label>
              <input
                id={`${fieldId}-currentPassword`}
                className={styles.formInput}
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                data-testid="pw-change-current"
                autoFocus
              />
            </div>

            <div className={styles.formGroup}>
              <label className={styles.formLabel} htmlFor={`${fieldId}-newPassword`}>
                {STRINGS.password.newPassword} *
              </label>
              <input
                id={`${fieldId}-newPassword`}
                className={styles.formInput}
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                data-testid="pw-change-new"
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
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                data-testid="pw-change-confirm"
              />
              {newPassword && confirmPassword && !passwordsMatch && (
                <div className={styles.error}>{STRINGS.password.mismatch}</div>
              )}
            </div>

            {error && <div className={styles.error}>{error}</div>}

            <div className={styles.formActions}>
              <button type="button" className={styles.cancelButton} onClick={safeClose}>
                {STRINGS.ui.cancel}
              </button>
              <button
                type="submit"
                className={styles.submitButton}
                disabled={!canSubmit}
                data-testid="pw-change-submit"
              >
                {STRINGS.password.change}
              </button>
            </div>
          </LockFieldset>
        </form>
      )}
    </div>
  );
}
