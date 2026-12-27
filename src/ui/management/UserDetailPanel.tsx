/**
 * Detail panel for a user row — also hosts the admin actions:
 * reset password, deactivate, reactivate, delete.
 */

import { useId, useRef, useState } from 'react';
import { useAuthStore } from '@/state/authStore';
import { useProjectStore } from '@/state/projectStore';
import { useUIStore } from '@/state/uiStore';
import { useUserStore } from '@/state/userStore';
import { useConfirmStore } from '@/state/confirmStore';
import { confirmDiscard } from '@/state/unsavedInput';
import { usePermission } from '@/hooks/usePermission';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useFieldSavedWhenLeft } from '@/hooks/useFieldSavedWhenLeft';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { STRINGS } from '@/config/strings';
import { hasPermission } from '@/config/permissions';
import type { User } from '@/domain/types';
import { LockFieldset } from '../common/LockFieldset';
import styles from './Management.module.css';

const AVAILABLE_ROLES = Object.keys(STRINGS.roles);

interface Props {
  user: User;
  onClose: () => void;
}

export function UserDetailPanel({ user, onClose }: Props) {
  const fieldId = useId();
  const authUser = useAuthStore((s) => s.authUser);
  const canManage = usePermission('user:manage');
  const canDelete = usePermission('user:delete');

  const deactivateUser = useUserStore((s) => s.deactivateUser);
  const reactivateUser = useUserStore((s) => s.reactivateUser);
  const fetchUserDetail = useUserStore((s) => s.fetchUserDetail);
  const deleteUser = useUserStore((s) => s.deleteUser);
  const updateUser = useUserStore((s) => s.updateUser);
  const resetUserPassword = useUserStore((s) => s.resetPassword);
  const clearError = useUserStore((s) => s.clearError);
  const error = useUserStore((s) => s.error);
  const requestConfirm = useConfirmStore((s) => s.request);

  // The reset dialog's lock; it freezes the whole panel, whose close
  // would close the reset with it (AC-757).
  const { inFlight, run, whenIdle } = useInFlight();
  const [resetOpen, setResetOpen] = useState(false);
  const [resetPw, setResetPw] = useState('');
  const [resetPwConfirm, setResetPwConfirm] = useState('');
  const [resetSuccess, setResetSuccess] = useState(false);
  const [emailDraft, setEmailDraft] = useState(user.email ?? '');
  const [nameDraft, setNameDraft] = useState(user.displayName);
  const [rolesDraft, setRolesDraft] = useState(user.roles);
  const [savingRoles, setSavingRoles] = useState(false);
  const isSelf = user.id === authUser?.id;

  const saveUser = async (change: Parameters<typeof updateUser>[1]) => {
    const ok = await updateUser(user.id, change);
    const { error: message } = useUserStore.getState();
    // Only this view shows the store's message; the banner shows everywhere.
    if (!ok && message && useUIStore.getState().activeView !== 'benutzer') {
      useProjectStore.getState().reportMutationError(message);
      clearError();
    }
    return ok;
  };

  const saveDisplayName = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(user.displayName);
      return;
    }
    if (trimmed === user.displayName) return;
    return saveUser({ displayName: trimmed }).then((ok) => {
      if (!ok) setNameDraft(user.displayName);
      return ok;
    });
  };
  const nameRef = useRef<HTMLInputElement>(null);
  const nameField = useFieldSavedWhenLeft(
    nameRef,
    nameDraft.trim() !== user.displayName,
    saveDisplayName,
  );

  const nextEmail = emailDraft.trim() || null;
  const saveEmail = () => {
    if (nextEmail === user.email) return;
    return saveUser({ email: nextEmail }).then((ok) => {
      if (!ok) setEmailDraft(user.email ?? '');
      return ok;
    });
  };
  const emailRef = useRef<HTMLInputElement>(null);
  const emailField = useFieldSavedWhenLeft(emailRef, nextEmail !== user.email, saveEmail);

  const nextRoles = (role: string) =>
    rolesDraft.includes(role) ? rolesDraft.filter((r) => r !== role) : [...rolesDraft, role];

  // The last role cannot go, nor one whose loss ends the own user:manage (AC-575).
  const canToggleRole = (role: string) => {
    const next = nextRoles(role);
    return next.length > 0 && !(isSelf && !hasPermission(next, 'user:manage'));
  };

  const toggleRole = async (role: string) => {
    const next = nextRoles(role);
    setRolesDraft(next);
    setSavingRoles(true);
    const ok = await saveUser({ roles: next });
    setSavingRoles(false);
    if (!ok) setRolesDraft(user.roles);
  };

  const resetPwMatch = resetPw === resetPwConfirm;

  const { askFirst } = useUnsavedInput([resetPw, resetPwConfirm], { saving: inFlight });
  const close = whenIdle(() => {
    // Escape does not leave the field, so closing would drop the text.
    if (!nameField.isTyping() && !emailField.isTyping()) {
      askFirst(onClose)();
      return;
    }
    void confirmDiscard().then((discard) => {
      if (discard) onClose();
    });
  });

  useEscapeKey(close);

  const handleDeactivate = async () => {
    const confirmed = await requestConfirm(STRINGS.ui.deactivateConfirm(user.displayName));
    if (!confirmed) return;
    onClose();
    await deactivateUser(user.id);
  };

  const handleReactivate = async () => {
    const confirmed = await requestConfirm(STRINGS.ui.reactivateConfirm(user.displayName));
    if (!confirmed) return;
    onClose();
    await reactivateUser(user.id);
  };

  const handleDelete = async () => {
    // AC-874. No confirmation if the load fails: the plain question would hide
    // the loss. The store holds the error.
    const detail = await run(() => fetchUserDetail(user.id));
    if (!detail) return;
    const { assignedProjectCount } = detail;
    const confirmed = await requestConfirm(
      assignedProjectCount > 0
        ? STRINGS.users.deleteWithAssignments(user.displayName, assignedProjectCount)
        : STRINGS.ui.deleteConfirm(user.displayName),
    );
    if (!confirmed) return;
    onClose();
    await deleteUser(user.id);
  };

  const handleResetPassword = async () => {
    if (!resetPw.trim() || !resetPwMatch) return;

    const ok = await run(() => resetUserPassword(user.id, resetPw));

    if (ok) {
      setResetSuccess(true);
      setResetPw('');
      setResetPwConfirm('');
    }
  };

  const openResetForm = () => {
    setResetOpen(true);
    setResetSuccess(false);
    setResetPw('');
    setResetPwConfirm('');
    clearError();
  };

  const cancelResetForm = whenIdle(
    askFirst(() => {
      setResetOpen(false);
      setResetPw('');
      setResetPwConfirm('');
    }),
  );

  // The reset is a dialog on top of the panel: Escape closes it first (AC-856).
  useEscapeKey(cancelResetForm, resetOpen);

  return (
    <div className={styles.formOverlay}>
      <div className={styles.formPanel}>
        <LockFieldset locked={inFlight}>
          <h2 className={styles.formTitle}>{user.displayName}</h2>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>{STRINGS.ui.username}</label>
            <div>{user.username}</div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-displayName`}>
              {STRINGS.ui.displayName}
            </label>
            {canManage ? (
              <input
                id={`${fieldId}-displayName`}
                ref={nameRef}
                className={styles.formInput}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={nameField.onBlur}
                data-testid="user-panel-displayname-input"
              />
            ) : (
              <div>{user.displayName}</div>
            )}
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>{STRINGS.ui.roles}</label>
            {canManage ? (
              <div className={styles.checkboxGroup}>
                {AVAILABLE_ROLES.map((role) => (
                  <label key={role} className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      checked={rolesDraft.includes(role)}
                      onChange={() => void toggleRole(role)}
                      disabled={savingRoles || !canToggleRole(role)}
                      data-testid={`user-panel-role-${role}`}
                    />
                    {STRINGS.roles[role]}
                  </label>
                ))}
              </div>
            ) : (
              <div>{user.roles.map((r) => STRINGS.roles[r] ?? r).join(', ')}</div>
            )}
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel} htmlFor={`${fieldId}-email`}>
              {STRINGS.ui.email}
            </label>
            {canManage ? (
              <input
                id={`${fieldId}-email`}
                ref={emailRef}
                className={styles.formInput}
                type="email"
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                onBlur={emailField.onBlur}
                data-testid="user-email-input"
                autoComplete="email"
              />
            ) : (
              <div>{user.email ?? '—'}</div>
            )}
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>{STRINGS.ui.status}</label>
            <span
              className={`${styles.badge} ${user.active ? styles.badgeActive : styles.badgeInactive}`}
            >
              {user.active ? STRINGS.ui.active : STRINGS.ui.inactive}
            </span>
          </div>

          {canManage && resetOpen && (
            <div className={styles.sectionDivider}>
              {resetSuccess ? (
                <div className={styles.resultBox}>{STRINGS.password.resetSuccess}</div>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleResetPassword();
                  }}
                >
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel} htmlFor={`${fieldId}-newPassword`}>
                      {STRINGS.password.newPassword} *
                    </label>
                    <input
                      id={`${fieldId}-newPassword`}
                      className={styles.formInput}
                      type="password"
                      value={resetPw}
                      onChange={(e) => setResetPw(e.target.value)}
                      data-testid="user-reset-pw-input"
                      autoFocus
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
                      value={resetPwConfirm}
                      onChange={(e) => setResetPwConfirm(e.target.value)}
                      data-testid="user-reset-pw-confirm"
                    />
                    {resetPw && resetPwConfirm && !resetPwMatch && (
                      <div className={styles.error}>{STRINGS.password.mismatch}</div>
                    )}
                  </div>
                  <div className={styles.formActions}>
                    <button type="button" className={styles.cancelButton} onClick={cancelResetForm}>
                      {STRINGS.ui.cancel}
                    </button>
                    <button
                      type="submit"
                      className={styles.submitButton}
                      disabled={!resetPw.trim() || !resetPwMatch}
                      data-testid="user-reset-pw-submit"
                    >
                      {STRINGS.password.resetPassword}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {error && <div className={styles.error}>{error}</div>}

          <div className={styles.formActions}>
            <button className={styles.cancelButton} onClick={close}>
              {STRINGS.ui.close}
            </button>
            {canManage && !resetOpen && (
              <button
                className={styles.actionButton}
                onClick={openResetForm}
                data-testid="user-reset-pw-button"
              >
                {STRINGS.password.resetPassword}
              </button>
            )}
            {canManage && user.active && (
              <button
                className={styles.dangerButton}
                onClick={() => void handleDeactivate()}
                data-testid="user-deactivate-button"
              >
                {STRINGS.ui.deactivate}
              </button>
            )}
            {canManage && !user.active && (
              <button
                className={styles.actionButton}
                onClick={() => void handleReactivate()}
                data-testid="user-reactivate-button"
              >
                {STRINGS.ui.reactivate}
              </button>
            )}
            {canDelete && user.id !== authUser?.id && (
              <button
                className={styles.dangerButton}
                onClick={() => void handleDelete()}
                data-testid="user-delete-button"
              >
                {STRINGS.ui.delete}
              </button>
            )}
          </div>
        </LockFieldset>
      </div>
    </div>
  );
}
