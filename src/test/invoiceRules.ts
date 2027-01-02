/**
 * What must hold between the stored invoices, their documents and their
 * numbers, asked in SQL of the tables and not of the code that writes them.
 * Call `expectSoundInvoices` after tests that issue or cancel through the app.
 * It does not fit a database into which a test wrote invoices by itself.
 */

import { sql, type SQL } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Database } from '../server/db/connection.js';

/** Each rule selects the `number` of every invoice that breaks it. */
const RULES: Record<string, SQL> = {
  'has no stored document': sql`
    SELECT i.number
    FROM invoices i
    LEFT JOIN attachments a ON a.id = i.rendered_pdf_binary_descriptor_id AND a.status = 'ready'
    WHERE i.status <> 'draft' AND a.id IS NULL`,

  'is missing below the counter': sql`
    SELECT s.series || lpad(n::text, greatest(4, length(n::text)), '0') AS number
    FROM (
      SELECT CASE kind WHEN 'invoice' THEN 'RE-' ELSE 'ST-' END || year || '-' AS series, next_value
      FROM invoice_sequence
    ) AS s
    CROSS JOIN generate_series(1, s.next_value - 1) AS n
    WHERE NOT EXISTS (
      SELECT FROM invoices i WHERE left(i.number, 8) = s.series AND substr(i.number, 9)::int = n
    )`,

  'is not below the counter': sql`
    SELECT i.number
    FROM invoices i
    LEFT JOIN invoice_sequence s
      ON left(i.number, 8) = CASE s.kind WHEN 'invoice' THEN 'RE-' ELSE 'ST-' END || s.year || '-'
    WHERE i.number IS NOT NULL AND (substr(i.number, 9)::int < s.next_value) IS NOT TRUE`,

  // IS NOT TRUE, so a missing amount counts as broken.
  'has amounts that do not add up': sql`
    SELECT i.number
    FROM invoices i
    CROSS JOIN LATERAL (
      SELECT (totals->>'netGrandTotal')::numeric AS net,
             (totals->>'taxGrandTotal')::numeric AS tax,
             (totals->>'grossGrandTotal')::numeric AS gross
    ) AS t
    CROSS JOIN LATERAL (
      SELECT sum((line->>'lineTotal')::numeric) AS net,
             bool_and((
               (line->>'lineTotal')::numeric
                 = round((line->>'quantity')::numeric * (line->>'unitPrice')::numeric, 2)
             ) IS TRUE) AS each_ok
      FROM jsonb_array_elements(i.lines) AS line
    ) AS l
    CROSS JOIN LATERAL (
      SELECT coalesce(sum((rate->>'net')::numeric), 0) AS net
      FROM jsonb_array_elements(i.deductions) AS deduction,
           jsonb_array_elements(deduction->'perRate') AS rate
    ) AS d
    CROSS JOIN LATERAL (
      SELECT coalesce(sum((rate->>'netSubtotal')::numeric), 0) AS net,
             coalesce(sum((rate->>'taxAmount')::numeric), 0) AS tax,
             coalesce(bool_and((
               (rate->>'taxAmount')::numeric
                 = round((rate->>'netSubtotal')::numeric * (rate->>'taxRate')::numeric / 100, 2)
             ) IS TRUE), true) AS each_ok
      FROM jsonb_array_elements(i.totals->'perRate') AS rate
    ) AS r
    CROSS JOIN LATERAL (
      SELECT bool_and((due.net = band.net) IS TRUE) AS each_ok
      FROM (
        SELECT rate, sum(net) AS net
        FROM (
          SELECT (line->>'taxRate')::numeric, (line->>'lineTotal')::numeric
          FROM jsonb_array_elements(i.lines) AS line
          UNION ALL
          SELECT (rate->>'taxRate')::numeric, -(rate->>'net')::numeric
          FROM jsonb_array_elements(i.deductions) AS deduction,
               jsonb_array_elements(deduction->'perRate') AS rate
          WHERE (rate->>'net')::numeric <> 0
        ) AS amount(rate, net)
        GROUP BY rate
      ) AS due
      FULL JOIN (
        SELECT (rate->>'taxRate')::numeric AS rate, (rate->>'netSubtotal')::numeric AS net
        FROM jsonb_array_elements(i.totals->'perRate') AS rate
      ) AS band USING (rate)
    ) AS b
    WHERE i.status <> 'draft'
      AND (
        l.each_ok
        AND l.net - d.net = t.net
        AND t.net + t.tax = t.gross
        AND r.tax = t.tax
        AND r.each_ok
        AND r.net = CASE i.tax_mode WHEN 'reverse_charge' THEN 0 ELSE t.net END
        AND (i.tax_mode = 'reverse_charge' OR b.each_ok)
      ) IS NOT TRUE`,

  'is cancelled without exactly one Storno over its amount': sql`
    SELECT i.number
    FROM invoices i
    LEFT JOIN invoices s ON s.cancellation_of = i.id
    WHERE i.status = 'cancelled'
    GROUP BY i.id
    HAVING count(s.id) <> 1
      OR (sum((s.totals->>'grossGrandTotal')::numeric)
          = -(i.totals->>'grossGrandTotal')::numeric) IS NOT TRUE`,

  'is the Storno of an invoice that is not cancelled': sql`
    SELECT s.number
    FROM invoices s
    JOIN invoices i ON i.id = s.cancellation_of
    WHERE i.status <> 'cancelled'`,
};

/** What is broken, like `RE-2026-0001 has no stored document`. */
export async function brokenInvoices(db: Pick<Database, 'execute'>): Promise<string[]> {
  const broken: string[] = [];
  for (const [rule, query] of Object.entries(RULES)) {
    const { rows } = await db.execute<{ number: string }>(sql`${query} ORDER BY number`);
    broken.push(...rows.map(({ number }) => `${number} ${rule}`));
  }
  return broken;
}

export async function expectSoundInvoices(db: Pick<Database, 'execute'>): Promise<void> {
  expect(await brokenInvoices(db)).toEqual([]);
}
