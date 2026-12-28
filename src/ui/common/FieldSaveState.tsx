/**
 * Below a field that saves when the user leaves it: what another user stored
 * meanwhile (AC-881), that its text is not saved (AC-882), or is being saved. The field names
 * it in `aria-describedby`.
 */

import { STRINGS } from '@/config/strings';
import type { FieldSavedWhenLeft } from '@/hooks/useFieldSavedWhenLeft';
import { FieldHint } from './FieldHint';
import styles from './FieldSaveState.module.css';

export function FieldSaveState({ field }: { field: FieldSavedWhenLeft }) {
  const { describedBy, storedElsewhere, failed, saving, retry } = field;
  if (!describedBy) return null;
  return (
    <div className={styles.state}>
      <div id={describedBy} className={styles.description}>
        {storedElsewhere !== undefined && (
          <FieldHint>{STRINGS.ui.changedMeanwhile(storedElsewhere)}</FieldHint>
        )}
        {saving && <span className={styles.saving}>{STRINGS.ui.saving}</span>}
        {failed && !saving && <span className={styles.failed}>{STRINGS.ui.notSaved}</span>}
      </div>
      {failed && (
        <button type="button" className={styles.retry} onClick={retry}>
          {STRINGS.ui.saveAgain}
        </button>
      )}
    </div>
  );
}
