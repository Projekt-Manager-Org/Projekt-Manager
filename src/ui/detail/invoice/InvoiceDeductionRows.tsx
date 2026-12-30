/**
 * The first rows of a final invoice's totals: the sum of its lines, then what
 * it deducts (data-model.md §5.15). None without a deduction other than 0.
 */

import { STRINGS } from '@/config/strings';
import { formatCalendarDateDE, formatCurrencyDE } from '@/domain/dateFormat';
import {
  deductedAmounts,
  sumOfLines,
  type InvoiceDeduction,
  type InvoiceLine,
} from '@/domain/invoice';

interface Props {
  lines: InvoiceLine[];
  deductions: InvoiceDeduction[];
  rowClassName: string | undefined;
}

export function InvoiceDeductionRows({ lines, deductions, rowClassName }: Props) {
  const amounts = deductedAmounts(deductions);
  if (amounts.length === 0) return null;
  return (
    <>
      <div className={rowClassName}>
        <dt>{STRINGS.invoices.totalsLines}</dt>
        <dd>{formatCurrencyDE(sumOfLines(lines))}</dd>
      </div>
      {amounts.map(({ invoiceId, number, issueDate, taxRate, net }) => (
        <div className={rowClassName} key={`${invoiceId}-${taxRate}`}>
          <dt>
            {STRINGS.invoices.totalsDeduction(number, formatCalendarDateDE(issueDate), taxRate)}
          </dt>
          <dd>{formatCurrencyDE(-net)}</dd>
        </div>
      ))}
    </>
  );
}
