# Remove Protected Data

The database refuses to delete issued and cancelled invoices ([AC-708](../spec/verification.md#1530-invoices)) and audit entries ([AC-642](../spec/verification.md#1523-audit-log)). This is the way past that for data that should never have existed, such as test invoices. The app offers none of it: it takes a shell on the database host.

A real invoice that is wrong is not a case for this: cancel it in the app. Whether an invoice may be removed at all is the operating company's decision ([Betriebsverantwortung](../compliance/betriebsverantwortung.md)).

| To remove                                     | Use                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A customer or project without issued invoices | The app                                                                                    |
| One invoice, with its PDF                     | [§ One invoice](#one-invoice)                                                              |
| All invoices, with their PDFs                 | [§ All invoices](#all-invoices)                                                            |
| An audit entry                                | [§ An audit entry](#an-audit-entry)                                                        |
| An attachment                                 | The app. The bucket destroys it later, once its lock and the Papierkorb window have passed |

## Before

1. Take a backup; it must print `run ok`. It is the only way back.

   ```bash
   docker exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js run
   ```

2. Write down what is removed, why and who decided it ([Operations record](index.md#operations-record)). The system keeps no record of the removal.

3. Open a database session on the host. The steps below are pasted into it.

   ```bash
   docker exec -it projekt-manager-db-1 psql -U pm -d projekt_manager
   ```

## One invoice

Give the number of the invoice (`RE-…`), never of a Storno: its Storno goes with it.

```sql
\set number '<RE-YYYY-NNNN>'
BEGIN;
CREATE TEMP TABLE removed ON COMMIT DROP AS
  SELECT i.* FROM invoices i
  JOIN invoices o ON o.id IN (i.id, i.cancellation_of)
  WHERE o.number = :'number' AND o.cancellation_of IS NULL;
ALTER TABLE invoices DISABLE TRIGGER invoices_block_delete;
DELETE FROM invoices WHERE id IN (SELECT id FROM removed);
ALTER TABLE invoices ENABLE TRIGGER invoices_block_delete;
DELETE FROM attachments WHERE id IN (SELECT rendered_pdf_binary_descriptor_id FROM removed);
SELECT number, status, issue_date, recipient->>'name' AS recipient, totals->>'grossGrandTotal' AS gross FROM removed;
```

Nothing is final yet. If the list shows exactly what should go, type `COMMIT;`, otherwise `ROLLBACK;`. Until then, nobody else can change an invoice; reading works.

What stays:

- **The number** is not issued again: a gap.
- **The PDF** in the bucket, until the app's [orphan sweep](object-storage-provisioning.md#orphan-reconciliation) hides it and its lock ends. The sweep hides nothing while no stored file at all is in use.
- **The audit entries**, and every backup taken before.
- **The project's state.** Once it has no other issued invoice, the app can delete the project.

## All invoices

Drafts go too.

```sql
BEGIN;
LOCK TABLE invoices;
SELECT status, count(*), min(number), max(number) FROM invoices GROUP BY status;
DELETE FROM attachments WHERE id IN (SELECT rendered_pdf_binary_descriptor_id FROM invoices);
TRUNCATE invoices;
```

Then `COMMIT;` or `ROLLBACK;`, as above; until then, nobody else can read or change an invoice. The same things stay.

To replace the data as a whole, import an export archive in the app afterwards. Before this step the import refuses to drop an issued invoice ([AC-367](../spec/verification.md#1514-data-exchange)). The archive must not hold the unwanted invoices, or they come back.

## An audit entry

Find its id:

```sql
SELECT id, created_at, action, entity_label FROM audit_log ORDER BY created_at DESC LIMIT 50;
```

```sql
\set entry '<id>'
BEGIN;
SET LOCAL pm.audit_log_removal = 'on';
DELETE FROM audit_log WHERE id = :'entry' RETURNING created_at, action, entity_label;
```

Then `COMMIT;` or `ROLLBACK;`, as above.

## After

The protection must be back on (`O`):

```sql
SELECT tgname, tgenabled FROM pg_trigger WHERE tgname IN ('invoices_block_delete', 'audit_log_append_only');
```

Open browser windows show the old data until reloaded.
