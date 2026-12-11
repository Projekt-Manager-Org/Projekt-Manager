-- Rows for scripts/ops/restore-bucket-objects.py: one per attachment, in
-- the helper's OBJECTS_TSV column order, absent values as ''. Each
-- object is rebuilt from these: the original's header from wrapped_dek,
-- the thumbnail's from wrapped_thumb_dek, the dumped body's format from
-- wrapped_dek_version, an invoice PDF with the number of the invoice that
-- renders it (#627, #1240). Pending rows are left out: their bodies were
-- never checked against their header, and the reaper removes them.
SELECT a.id                                 AS id,
       a.original_key                       AS original_key,
       COALESCE(a.thumb_key, '')            AS thumb_key,
       COALESCE(a.wrapped_dek, '')          AS wrapped_dek,
       COALESCE(a.wrapped_thumb_dek, '')    AS wrapped_thumb_dek,
       a.wrapped_dek_version                AS wrapped_dek_version,
       COALESCE(i.number, '')               AS invoice_number,
       COALESCE(a.version_id, '')           AS version_id,
       COALESCE(a.thumb_version_id, '')     AS thumb_version_id
  FROM attachments a
  LEFT JOIN invoices i ON i.rendered_pdf_binary_descriptor_id = a.id
 WHERE a.status <> 'pending';
