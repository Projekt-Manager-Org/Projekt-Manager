/** Below a form field: what another user stored instead of the entry (AC-379). */

import { STRINGS } from '@/config/strings';
import type { StoredHint as Hint } from '@/hooks/useFormValues';
import { FieldHint } from './FieldHint';

export function StoredHint({ hint }: { hint: Hint | undefined }) {
  if (hint?.text === undefined) return null;
  return <FieldHint id={hint.id}>{STRINGS.ui.storedInstead(hint.text)}</FieldHint>;
}
