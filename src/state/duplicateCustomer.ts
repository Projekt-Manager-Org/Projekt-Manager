/**
 * AC-865: a second customer of the same name is created only after the user
 * confirms. Shared by the customer create form and the email intake.
 *
 * Asks the server at save instead of relying on the form's list of matches,
 * which lags behind fast typing.
 */

import { customerApi } from '@/api/client';
import { STRINGS } from '@/config/strings';
import { useConfirmStore } from './confirmStore';
import { handleSessionExpired } from './sessionExpired';

export type NameCheck = { proceed: true } | { proceed: false; error: string | null };

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** `ownId` is the id the new customer will be stored under: when an earlier
 * try stored it but its answer was lost, it is no other customer. `onAsking`
 * learns whether the user is being asked. Once the form was left, nothing is
 * asked, and the customer is not stored either: that would be a surprise. */
export async function confirmNewCustomerName(
  name: string,
  ownId: string,
  {
    onAsking,
    hasLeft,
  }: {
    onAsking: (asking: boolean) => void;
    hasLeft: () => boolean;
  },
): Promise<NameCheck> {
  const trimmed = name.trim();
  const result = await customerApi.list({ search: trimmed });
  if (!result.ok) {
    if (result.sessionExpired) {
      handleSessionExpired();
      return { proceed: false, error: null };
    }
    return { proceed: false, error: result.error.message };
  }
  if (hasLeft()) return { proceed: false, error: STRINGS.errors.mutationFailed };
  if (!result.data.customers.some((c) => c.id !== ownId && sameName(c.name, trimmed))) {
    return { proceed: true };
  }
  onAsking(true);
  const confirmed = await useConfirmStore
    .getState()
    .request(STRINGS.customers.duplicateNameConfirm(trimmed), {
      confirmLabel: STRINGS.ui.createAnyway,
    });
  onAsking(false);
  return confirmed ? { proceed: true } : { proceed: false, error: null };
}
