# Layer 2 Backup — Disaster Recovery

Restore the production database from the most recent encrypted backup. Run when production PostgreSQL is lost, corrupt, or diverged. Decryption happens only on the operator workstation; the VPS's backup container fetches the ciphertext ([without the VPS](#without-the-vps): the same image on the workstation), and the production database is touched only in §3.

Concept map: [overview.md](overview.md). Design rationale: [ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md).

## 1. Pick the dump

Needs the [operator scripts' prerequisites](../index.md#operator-scripts) and the backup container running on the VPS — it holds the backup storage key; only ciphertext reaches the workstation. VPS gone: [without the VPS](#without-the-vps). List the daily backups, oldest first:

```bash
scripts/ops/drill-backup.sh --list
TS='2026-04-17T02:00:12.345Z'   # the newest from before the incident, exactly as listed
```

Every listed dump passed verify-on-create. On a rebuilt VPS, the fresh backup service soon uploads a dump of the empty database: it is listed newest and verifies too.

## 2. Download, decrypt and verify

```bash
mkdir -p -m 700 ~/restore
scripts/ops/drill-backup.sh --ts "$TS" --out ~/restore   # paste the backup identity
```

The [script](../../../scripts/ops/drill-backup.sh) downloads the pair through the backup container, decrypts it with the workstation's `age`, and restores it into a throwaway Postgres in the backup image, with no network, comparing every table with the manifest — the in-container drill's own check. Only on a pass does it keep `~/restore/${TS}.dump`.

- `no identity matched any of the recipients` — the dump was encrypted to a different public key: the wrong identity, or the key was rotated ([rotation.md](rotation.md) step 2) after this dump. Use the retired identity ([Key custody](../index.md#key-custody)).
- `verify failed: mismatch on <table>` or `restore: …` — this dump is not trustworthy: try the next older one, and escalate per [troubleshooting.md](troubleshooting.md).

### Without the VPS

The VPS is gone and not rebuilt yet: run the same image on the workstation, with the backup recovery key from the password manager ([setup.md §1.3](setup.md#13-create-the-backup-recovery-key-read-only)) and the backup identity in a [working file](../index.md#working-file) (`$W/identity.txt`). Image: the last deployed `sha-<commit>`, or that of `main`.

```bash
IMAGE=ghcr.io/projekt-manager-org/projekt-manager-backup:sha-<commit>
read -rs BACKUP_STORAGE_SECRET_KEY && export BACKUP_STORAGE_SECRET_KEY   # paste, Enter
install -d -m 700 ~/restore ~/restore/enc   # not in $W: `fetch` wants 500 MB to stay free, and the identity stays out of the networked container
bs() { docker run --rm --user "$(id -u)" -v ~/restore/enc:/w -e BACKUP_STORAGE_SECRET_KEY \
  -e BACKUP_STORAGE_ENDPOINT=<STORAGE_ENDPOINT> -e BACKUP_STORAGE_REGION=<STORAGE_REGION> \
  -e BACKUP_STORAGE_BUCKET=<bucket> -e BACKUP_STORAGE_ACCESS_KEY=<keyId> "$IMAGE" "$@"; }
bs list                       # pick TS as in §1
bs fetch /w --ts "$TS"
age -d -i "$W/identity.txt" -o "$W/dump" ~/restore/enc/"$TS.dump.age"
age -d -i "$W/identity.txt" -o "$W/manifest.json" ~/restore/enc/"$TS.manifest.json.age"
chmod 0644 "$W/dump" "$W/manifest.json"   # the image's uid 70 reads them; $W stays 0700
docker run --rm --network none --log-driver none --read-only --tmpfs /tmp:rw,size=1g \
  -v "$W/dump:/w/dump:ro" -v "$W/manifest.json:/w/manifest.json:ro" "$IMAGE" verify /w/dump /w/manifest.json
unset BACKUP_STORAGE_SECRET_KEY
```

An archive from before the move to B2: the same, with the R2 read-only token, its endpoint, and region `auto`.

`verify ok` → keep the dump for §3, owner-only, then tear down:

```bash
mkdir -p -m 700 ~/restore && install -m 600 "$W/dump" ~/restore/"${TS}.dump"
rm -rf "$W" ~/restore/enc
```

<a id="hidden-dumps"></a>

### Hidden dumps

`list` shows fewer dumps than expected, or none: someone with the backup storage key hid them. A hidden dump survives until its lock ends — act within the lock window. Master key:

```bash
b2 account authorize                         # master key; prompts
B=<bucket>                                   # password-manager entry
b2 ls --versions --long "b2://$B/daily/"      # hidden ones: action "hide"
b2 file unhide "b2://$B/daily/<name>"         # each hidden dump and manifest
b2 account clear
```

Then rotate the backup storage key ([rotation.md](rotation.md)).

## 3. Restore into production

Two paths exist; this runbook supports **(a) only**. Path (b) — targeted table-level restore — is out of scope for this iteration.

**(a) Replace the database in place (maintenance window, downtime).** You are about to drop `projekt_manager` and replace it with the restored state — irreversible. The cluster and its `pgdata` volume stay: the new database gets fresh files, cluster-wide state and the disk are reused.

1. Announce the maintenance window.
2. SSH to the VPS as `deploy`. Use `docker` directly, not `docker compose`: compose re-parses `docker-compose.yml`, needs every secret in shell env and aborts with `CLOUDFLARE_API_TOKEN must be declared`.

   Stop every DB client — `app`, `caddy`, and `backup`. Leaving `backup` up would keep a live connection to `projekt_manager`, which makes the `DROP DATABASE` in step 4 fail with "database is being accessed by other users":

   ```bash
   docker stop projekt-manager-app-1 projekt-manager-caddy-1 projekt-manager-backup-1
   ```

3. Copy the decrypted dump from the operator workstation to the VPS:
   ```bash
   # workstation
   scp ~/restore/"${TS}.dump" hetzner:/tmp/
   ```
4. On the VPS: drop and recreate the DB, then restore. `DROP DATABASE … WITH (FORCE)` (Postgres 13+) terminates any stray connection Postgres itself holds — defensive even after step 2, since an internal autovacuum or orphaned session can still hold a connection for a beat. `docker exec -i` pipes the local dump file into `pg_restore`'s stdin inside the container:
   ```bash
   docker exec projekt-manager-db-1 \
     psql -U pm -d postgres -c 'DROP DATABASE projekt_manager WITH (FORCE)' -c 'CREATE DATABASE projekt_manager'
   docker exec -i projekt-manager-db-1 \
     pg_restore --clean --if-exists --no-owner --no-privileges -U pm -d projekt_manager < /tmp/${TS}.dump
   ```
5. Recover what the dump lost, then advance the invoice numbering ([AC-368](../../spec/verification.md#1522-backup-and-recovery)). Every object written after `TS` has no row now, but carries its own wrapped DEK — run this **before** the app serves again: the app's orphan sweep hides row-less objects, and the trash lifecycle (`L`) then destroys them.

   **a. Recover objects** — on the workstation, with the binary identity in a [working file](../index.md#working-file) and the read-only recovery key ([object-storage-provisioning.md § Recovery key](../object-storage-provisioning.md#recovery-key-read-only)). The cutoff sits one hour plus the attachment orphan-reaper TTL before `TS`: an object is written before its row commits, and a row still `pending` in the dump is reaped after the restore.

   ```bash
   TTL_MIN=15   # ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES from the VPS .env (default 15)
   CUTOFF=$(date -u -d "@$(( $(date -u -d "$TS" +%s) - 3600 - TTL_MIN * 60 ))" +%Y-%m-%dT%H:%M:%SZ)
   read -rs STORAGE_SECRET_KEY && export STORAGE_SECRET_KEY   # paste the recovery applicationKey, Enter
   STORAGE_ENDPOINT=<B2 S3 endpoint> STORAGE_BUCKET=<bucket> STORAGE_REGION=<region> \
   STORAGE_ACCESS_KEY=<recovery keyId> \
     npx tsx scripts/binary-key/recover-objects.ts \
       --identity "$W/identity.txt" --since "$CUTOFF" --out ~/restore/objects
   unset STORAGE_SECRET_KEY
   rm -rf "$W"
   ```

   `~/restore/objects/index.json` lists every version since the cutoff. Keys of non-`pending` rows in the restored DB need nothing. A `pending` row counts as lost: the orphan reaper deletes it and its objects once the app starts. List the rest:

   ```bash
   # VPS
   docker exec projekt-manager-db-1 psql -U pm -d projekt_manager -tAc "
     SELECT original_key FROM attachments WHERE status <> 'pending'
     UNION SELECT thumb_key FROM attachments WHERE status <> 'pending' AND thumb_key IS NOT NULL" > /tmp/kept-keys.txt
   # workstation
   scp hetzner:/tmp/kept-keys.txt ~/restore/
   jq -r --rawfile kept ~/restore/kept-keys.txt '
     ($kept | split("\n") | map(select(. != "") | {(.): true}) | add // {}) as $k
     | .[] | select($k[.key] | not) | "\(.outcome)\t\(.key)\t\(.file // .error)"' ~/restore/objects/index.json
   ```

   For each listed line: an `invoices/…` plaintext is the only remaining copy of an invoice issued after the backup — hand it to the operating company for its invoice records ([Betriebsverantwortung §2.8](../../compliance/betriebsverantwortung.md#2-grenzen-des-systems)); an `attachments/….orig` plaintext is re-uploaded by hand (`.thumb` files are previews — skip them). A non-zero exit lists `failed` entries: record them in the incident record and continue — the numbering step covers their numbers.

   **b. Advance the numbering.** Per `(year, kind)`, the highest invoice number in the index — recovered and failed versions alike:

   ```bash
   jq -r '[.[] | select(.key | startswith("invoices/"))] as $inv
     | if ($inv | any(.invoiceNumber == null)) then "FALLBACK \($inv | length)"
       else $inv | map(.invoiceNumber | capture("^(?<k>RE|ST)-(?<y>[0-9]{4})-(?<n>[0-9]+)$"))
         | group_by(.k + .y)[]
         | "\(if .[0].k == "RE" then "invoice" else "storno" end) \(.[0].y) \(map(.n | tonumber) | max)"
       end' ~/restore/objects/index.json
   ```

   For each `<kind> <year> <max>` line, on the VPS (the stored `next_value` is the next number handed out):

   ```bash
   docker exec -i projekt-manager-db-1 psql -U pm -d projekt_manager -v ON_ERROR_STOP=1 <<SQL
   INSERT INTO invoice_sequence (year, kind, next_value) VALUES (<year>, '<kind>', <max> + 1)
   ON CONFLICT (year, kind) DO UPDATE
     SET next_value = GREATEST(invoice_sequence.next_value, EXCLUDED.next_value), updated_at = now();
   SQL
   ```

   `FALLBACK <N>` means an invoice PDF without a readable number: instead advance every `(year, kind)` from the cutoff's year to the current year by `N` — an upper bound, any surplus becomes unused numbers (a gap):

   ```bash
   N=<N>; Y0=${CUTOFF:0:4}
   docker exec -i projekt-manager-db-1 psql -U pm -d projekt_manager -v ON_ERROR_STOP=1 <<SQL
   INSERT INTO invoice_sequence (year, kind, next_value)
   SELECT y, k, 1 + ${N}
   FROM generate_series(${Y0}, EXTRACT(YEAR FROM now() AT TIME ZONE 'Europe/Berlin')::int) AS y,
        unnest(ARRAY['invoice', 'storno']) AS k
   ON CONFLICT (year, kind) DO UPDATE
     SET next_value = invoice_sequence.next_value + ${N}, updated_at = now();
   SQL
   ```

   Record the printed sequence (`SELECT year, kind, next_value FROM invoice_sequence ORDER BY year, kind;`) in the incident record — it explains any gap. A recovered PDF whose number the DB still lacks may also be a never-issued orphan of a rolled-back issuance; the sent copy decides.

6. On the VPS: shred the plaintext dump and drop the key list.
   ```bash
   shred -u /tmp/${TS}.dump
   rm /tmp/kept-keys.txt
   ```
7. On the VPS: restart the stack and verify. `scripts/deploy.sh` already includes `--profile backup` so this also brings the backup service back up:
   ```bash
   /opt/projekt-manager/scripts/deploy.sh
   ```
   On start, the app returns attachments hidden since `TS` to the Papierkorb ([AC-802](../../spec/verification.md#1526-attachments)). If that fails, the app refuses to start ([AC-803](../../spec/verification.md#1526-attachments)): read `docker logs projekt-manager-app-1 --tail=50`, fix, re-run `deploy.sh` — moved rows stay moved.

**(b) A few records or files.** A targeted restore is not in scope. Take them from the latest export by hand ([Ways back](../../../DATA.md#ways-back)). If that does not cover it, open an issue with the affected tables and timestamp; do not attempt without a new runbook entry.

## 4. Post-restore checklist

- [ ] `curl https://${DOMAIN}/api/health` returns 200 from a WireGuard client.
- [ ] Log in as the owner; confirm project counts match the manifest expectations.
- [ ] Record the reconcile counts in the incident record: `docker logs projekt-manager-app-1 | grep attachment-hidden-content-reconcile` — one line per start; `moved_count` returned to the Papierkorb (sum them), the last `unlisted_count − moved_count` still show „Datei fehlt“.
- [ ] `meta_backup_status` row exists and is fresh (the first post-restore scheduled tick will overwrite it).
- [ ] Freshness badge renders green after the next backup run.
- [ ] Shred the local copy: `shred -u ~/restore/${TS}.dump`.
- [ ] Once §3 (a) step 5's invoices are filed and attachments re-uploaded, shred the recovered plaintexts: `find ~/restore/objects -type f -exec shred -u {} + && rm -rf ~/restore/objects`.
- [ ] Rotate any credentials that may have been exposed during the incident ([rotation.md](rotation.md)).
