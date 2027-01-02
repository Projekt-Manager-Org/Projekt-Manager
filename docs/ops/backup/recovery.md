# Layer 2 Backup — Disaster Recovery

Replaces the production database with a backup. Run it when the database is lost, corrupt or diverged. A few lost records or files need no restore: [Ways back](../../../DATA.md#ways-back). Only the data, without the system: [below](#only-the-data).

Concept map: [overview.md](overview.md). Design rationale: [ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md).

```text
pick the backup, paste three secrets
  → fetch, decrypt and check the backup, on this computer
  → you type RESTORE
  → app off; the backup goes into a second database
  → files that arrived after the backup are saved to ~/restore
  → the invoice numbering moves past the numbers already given out
  → the second database replaces the old one
  → you start the app and take care of the saved files
```

Not by hand with `pg_restore`: the app hides every file its database does not know, and they are later destroyed; invoice numbers would be given out twice ([AC-368](../../spec/verification.md#1522-backup-and-recovery)).

## 1. Prepare

- The [operator scripts' prerequisites](../index.md#operator-scripts).
- From the password manager:

  | Secret          | Opens                       | Entry                                                                                                                         |
  | --------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
  | Binary keyring  | Photos and invoices         | `AGE-SECRET-KEY-…` lines, all of them                                                                                         |
  | B2 recovery key | The bucket with these files | `keyID` and `applicationKey` of `prmng-recovery` ([§ Recovery key](../object-storage-provisioning.md#recovery-key-read-only)) |
  | Backup identity | The backups                 | One `AGE-SECRET-KEY-PQ-…` line                                                                                                |

- **New server?** Set it up first, with the old buckets and keys ([the copies of `.env` and `secrets.env.age`](../manual-deploy.md#keep-a-copy)): [server-setup.md](../server-setup.md), then [setup.md §3–4](setup.md#3-push-the-values-to-the-vps). Upload nothing and let nobody in before the restore: once the empty database knows a single file, the app hides all others within a day.
- Tell the users: the app is off for up to half an hour.

## 2. Restore

On the workstation, from the repo checkout:

```bash
scripts/ops/restore-backup.sh
```

It asks for all it needs and checks each answer. If it stops, it says what state the server is in; running it again starts over.

| It says                                                             | Do                                                                                                                                                                                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `the database server … does not answer`                             | On the VPS: `docker logs projekt-manager-db-1 --tail=50`. If its files are broken: [start with an empty database](../recover-from-schema-change.md#1-wipe-and-redeploy-vps), then go on as on a new server (§1) |
| `cannot inspect …`, `cannot read …`, `… does not start`             | A container is missing or broken: run `/opt/projekt-manager/scripts/deploy.sh` on the VPS                                                                                                                       |
| `no backup is listed`                                               | [Hidden dumps](#hidden-dumps)                                                                                                                                                                                   |
| `the backups cannot be listed`                                      | Backup storage is down or refuses its key: `docker logs projekt-manager-backup-1 --tail=50` on the VPS, [troubleshooting.md](troubleshooting.md)                                                                |
| `B2 does not accept this key`                                       | Take `prmng-recovery`, not the backup storage key                                                                                                                                                               |
| `no identity matched`                                               | The key was rotated after this backup ([rotation.md](rotation.md)): paste the retired one ([Key custody](../index.md#key-custody))                                                                              |
| `did not pass the check`, above it `Failed query … FROM "<table>"`  | [Backup from before a schema change](#backup-from-before-a-schema-change)                                                                                                                                       |
| `did not pass the check`, anything else above it                    | The backup is damaged. Take the next older one, and escalate per [troubleshooting.md](troubleshooting.md)                                                                                                       |
| `No space left on device`, after `Sending the backup to the server` | The old and the new database need room side by side. If the old one is of no use, delete it on the VPS: `docker exec projekt-manager-db-1 dropdb -U pm --force projekt_manager`. Run the script again           |
| `… arrived after the backup and cannot be read`                     | Connection broken: run it again. Otherwise type `LOST` and record them in the incident record                                                                                                                   |

At the end it prints the command that starts the app. If it reports `baseline schema mismatch`: [Backup from before a schema change](#backup-from-before-a-schema-change), step 3. If the app refuses to start for another reason, read `docker logs projekt-manager-app-1 --tail=50` on the VPS, fix, run the command again ([AC-803](../../spec/verification.md#1526-attachments)).

## 3. The saved files

The report in the folder the script names lists them, with time and project. The app does not know them:

- `invoices/` — issued after the backup. Hand them to the operating company for its invoice records ([Betriebsverantwortung §2.8](../../compliance/betriebsverantwortung.md#2-grenzen-des-systems)). One that no customer has comes from an attempt that was cut off. All these numbers stay a gap in the app.
- `uploads/<project number>/` — upload them again by hand. A file its user had deleted since the backup is among them too.
- `duplicates/` — a second PDF with the same invoice number, or a second version of a file, from an attempt that was cut off. If a customer has this PDF and not the one in `invoices/`, hand it over too.

## 4. Checklist

- [ ] Log in as the owner: the newest projects from before the backup are there.
- [ ] The backup badge is green after the next backup run.
- [ ] Copy the time of the backup and the next invoice numbers from the report into the incident record: they explain the gap in the numbers. Not the whole report, it holds project titles.
- [ ] Attachments deleted since the backup are back in the Papierkorb ([AC-802](../../spec/verification.md#1526-attachments)): `docker logs projekt-manager-app-1 | grep attachment-hidden-content-reconcile` on the VPS. Record `moved_count`; `unlisted_count − moved_count` show „Datei fehlt“.
- [ ] Invoices handed over, files uploaded again: delete the folder.
- [ ] Rotate any credentials that may have been exposed during the incident ([rotation.md](rotation.md)).

## Only the data

The backup as a plain Postgres dump. Needs the B2 master key, the backup identity, `b2` and `age`; no server, no script:

```bash
b2 account authorize                                        # master key; prompts
B=<bucket>                                                  # password-manager entry, or: b2 bucket list
b2 ls "b2://$B/daily/" | grep dump | tail -20               # about a day; the newest is last
b2 file download "b2://$B/daily/<time>.dump.age" dump.age
b2 account clear
stty -echo; age -d -i - -o backup.dump dump.age; stty echo  # paste the identity, Enter, Ctrl-D
```

Load it into an empty Postgres 17 database: `pg_restore --no-owner --no-privileges -d <database> backup.dump`. It holds everything except the files themselves: photos and invoice PDFs stay in their own bucket ([binary-key/recovery.md](../binary-key/recovery.md)). The dump is not encrypted any more.

## Backup from before a schema change

Such a backup runs only with the app version of its time. On the VPS:

1. Find the commit deployed at that time, and check that its images are still there. The server keeps the last three versions:

   ```bash
   git -C /opt/projekt-manager reflog --date=iso
   docker images | grep <commit>       # projekt-manager, projekt-manager-backup, projekt-manager-db
   ```

2. [Wipe](../recover-from-schema-change.md#1-wipe-and-redeploy-vps) and deploy that version: `/opt/projekt-manager/scripts/deploy.sh <commit>`. Then go on as on a new server (§1).
3. After the restore, start the app with the same command, `<commit>` included. Without it, the newest version is deployed, which refuses this database.

## Hidden dumps

The list is empty or too short: someone with the backup storage key hid the dumps. A hidden dump survives until its lock ends — act within the lock window. Master key:

```bash
b2 account authorize                         # master key; prompts
B=<bucket>                                   # password-manager entry
b2 ls --versions --long "b2://$B/daily/"      # hidden ones: action "hide"
b2 file unhide "b2://$B/daily/<name>"         # each hidden dump and manifest
b2 account clear
```

Then rotate the backup storage key ([rotation.md](rotation.md)).
