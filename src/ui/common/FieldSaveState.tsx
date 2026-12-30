/**
 * Below a field that saves when the user leaves it: what another user stored
 * meanwhile (AC-881), and whether its text is not saved (AC-882), will be, is
 * being or has been saved. The field names it in `aria-describedby`.
 */

import { STRINGS } from '@/config/strings';
import type { FieldSavedWhenLeft } from '@/hooks/useFieldSavedWhenLeft';
import { FieldHint } from './FieldHint';
import styles from './FieldSaveState.module.css';

export function FieldSaveState({ field }: { field: FieldSavedWhenLeft }) {
  const { describedBy, storedElsewhere, failed, savedOnLeave, saving, saved, retry } = field;
  if (!describedBy) return null;
  return (
    <div className={styles.state}>
      <div id={describedBy} className={styles.description}>
        {storedElsewhere !== undefined && (
          <FieldHint>{STRINGS.ui.changedMeanwhile(storedElsewhere)}</FieldHint>
        )}
        {savedOnLeave && <span className={styles.progress}>{STRINGS.ui.savedOnLeave}</span>}
        {saving && <span className={styles.progress}>{STRINGS.ui.saving}</span>}
        {saved && <span className={styles.progress}>{STRINGS.ui.saved}</span>}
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
