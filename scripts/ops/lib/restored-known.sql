-- What a restored database knows, for restored-files.jq. A pending upload does
-- not count: the app deletes its row, with its files (AC-368).
SELECT json_build_object(
  'keys', (SELECT coalesce(json_agg(key), '[]') FROM (
    SELECT original_key AS key FROM attachments WHERE status <> 'pending'
    UNION SELECT thumb_key FROM attachments WHERE status <> 'pending' AND thumb_key IS NOT NULL) k),
  'numbers', (SELECT coalesce(json_agg(number), '[]') FROM invoices WHERE number IS NOT NULL),
  'projects', (SELECT coalesce(json_object_agg(id, json_build_object('number', number, 'title', title)), '{}')
    FROM projects));
