/** The stored lines of a draft whose lines the user changed too (AC-379). */

import { STRINGS } from '@/config/strings';
import { formatCurrencyDE } from '@/domain/dateFormat';
import { UNIT_PRICE_MAX_DECIMALS } from '@/domain/invoice';
import { FieldHint } from '@/ui/common/FieldHint';
import { parseDecimalInput } from '@/ui/utils/decimalInput';
import type { LineDraft } from './InvoiceDraftForm';
import styles from './InvoiceSection.module.css';

export function StoredInvoiceLines({ id, lines }: { id: string; lines: LineDraft[] }) {
  return (
    <FieldHint id={id}>
      {STRINGS.invoices.formStoredLines}
      <ul className={styles.storedLines} data-testid="invoice-stored-lines">
        {lines.map((line, i) => (
          <li key={i}>
            {[line.quantity, line.unit, line.description].filter(Boolean).join(' ')}
            {` · ${formatCurrencyDE(parseDecimalInput(line.unitPrice), UNIT_PRICE_MAX_DECIMALS)} · ${line.taxRate} %`}
          </li>
        ))}
      </ul>
    </FieldHint>
  );
}
