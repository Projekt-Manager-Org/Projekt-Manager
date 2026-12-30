/**
 * The details of an audit entry (AC-186): a table of its recorded fields,
 * before and after the change. An export records plain values instead of a
 * change (AC-332); they show in one column.
 */

import { labelForAuditField } from '@/config/auditFieldLabels';
import { STRINGS } from '@/config/strings';
import { isPayloadDiff } from '@/domain/audit';
import { formatAuditValue, NO_VALUE } from './auditFieldValue';
import styles from './ActivityFeedRow.module.css';

interface Props {
  payload: unknown;
}

interface Column {
  heading: string;
  values: Record<string, unknown>;
}

function columnsOf(payload: unknown): Column[] {
  if (isPayloadDiff(payload)) {
    return [
      { heading: STRINGS.audit.drawerBefore, values: payload.before ?? {} },
      { heading: STRINGS.audit.drawerAfter, values: payload.after ?? {} },
    ];
  }
  return [{ heading: STRINGS.ui.value, values: payload as Record<string, unknown> }];
}

export function PayloadDrawer({ payload }: Props) {
  const columns = columnsOf(payload);
  const keys = new Set(columns.flatMap(({ values }) => Object.keys(values)));
  const rows = [...keys].flatMap((key) => {
    const label = labelForAuditField(key);
    return label === null ? [] : [{ key, label }];
  });

  if (rows.length === 0) {
    return <span className={styles.drawerValueNull}>{NO_VALUE}</span>;
  }

  return (
    <table className={styles.drawerTable}>
      <thead>
        <tr>
          <th>{STRINGS.audit.drawerField}</th>
          {columns.map(({ heading }) => (
            <th key={heading}>{heading}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ key, label }) => (
          <tr key={key}>
            <td>{label}</td>
            {columns.map(({ heading, values }) => {
              const text = formatAuditValue(key, values[key]);
              return (
                <td
                  key={heading}
                  className={text === NO_VALUE ? styles.drawerValueNull : styles.drawerValue}
                >
                  {text}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
