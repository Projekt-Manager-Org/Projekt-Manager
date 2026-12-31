# SQL that moves the invoice numbering past every number given out since the
# backup, from the index of recover-objects.ts. Failed versions count too: the
# index has their number. $year: the first year to consider.
#
# A PDF without a readable number: each number given out since the backup has a
# PDF, so moving every sequence by their count passes them all. What was not
# used stays a gap.

[.[] | select(.key | startswith("invoices/"))] as $pdfs
| [$pdfs[] | .invoiceNumber // "" | capture("^(?<kind>RE|ST)-(?<year>[0-9]{4})-(?<n>[0-9]{4,9})$")] as $numbers
| if ($numbers | length) == ($pdfs | length) then
    $numbers | group_by([.kind, .year])[]
    | (if .[0].kind == "RE" then "invoice" else "storno" end) as $kind
    | (map(.n | tonumber) | max + 1) as $next
    | "INSERT INTO invoice_sequence (year, kind, next_value) VALUES (\(.[0].year), '\($kind)', \($next))
       ON CONFLICT (year, kind) DO UPDATE
         SET next_value = GREATEST(invoice_sequence.next_value, EXCLUDED.next_value), updated_at = now();"
  else
    ($pdfs | length) as $n
    | "INSERT INTO invoice_sequence (year, kind, next_value)
       SELECT y, k, 1 + \($n)
       FROM generate_series(\($year), EXTRACT(YEAR FROM now() AT TIME ZONE 'Europe/Berlin')::int) AS y,
            unnest(ARRAY['invoice', 'storno']) AS k
       ON CONFLICT (year, kind) DO UPDATE
         SET next_value = invoice_sequence.next_value + \($n), updated_at = now();"
  end
