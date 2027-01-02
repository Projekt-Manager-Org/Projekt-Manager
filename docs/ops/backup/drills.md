# Layer 2 Backup — Drills

Drills prove the encrypted round-trip against the real bucket. There are three kinds:

- **Tier 2 in-container drill** — runs after every scheduled backup, unattended, but only when the operator's private identity is loaded into the VPS tmpfs. See [§ Loading the backup key](#loading-the-backup-key-on-the-vps).
- **Monthly operator-workstation drill** — a manual end-to-end restore the operator performs on their own machine. Closes the gap Tier 2 cannot see. See [§ Monthly drill](#monthly-operator-workstation-drill).
- **Restore on staging, twice a year** — a deleted database, brought back with the runbook. See [§ Restore on staging](#restore-on-staging-twice-a-year).

Concept map: [overview.md](overview.md). Design rationale: [ADR-0020 §Decision](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#decision).

## Loading the backup key on the VPS

Tier 2 needs the private identity on the VPS. `load-backup-key.sh` writes it to a tmpfs mount inside the `backup` container and never anywhere else ([AC-175](../../spec/verification.md#1522-backup-and-recovery)).

**Location:** `scripts/backup/load-backup-key.sh` in the repo. `Dockerfile.backup` copies it into the image at `/usr/local/bin/load-backup-key` (no `.sh`) — that is the only path the operator ever invokes, via `docker exec` into the running backup container. The tmpfs target inside the container is `/run/backup-key/identity` (file mode 0400, owned by the container's non-root `postgres` user (UID 70); the tmpfs mount itself is mode 0700 uid=70 gid=70).

**Deploy auto-prompt:** `scripts/deploy.sh` checks `/run/backup-key/identity` after `docker compose --profile backup up -d` and invokes `load-backup-key` interactively when the tmpfs is empty (the common case after a deploy that recreated the backup container). Have the backup identity's password-manager entry at hand when running a deploy — that's the single intended trigger for the steps below in normal operation. The standalone invocation documented here remains the recovery path for ad-hoc reloads (operator-initiated rotation, post-VPS-reboot without a redeploy, container restart triggered outside the deploy flow).

You are about to write private key material into RAM on the VPS; this is cleared on reboot or on container recreation, and can be overwritten by rerunning the script.

1. Copy the backup identity's password-manager entry ([Key custody](../index.md#key-custody)) to the clipboard — full text, comment lines and the `AGE-SECRET-KEY-PQ-1...` body.
2. SSH to the VPS as `deploy`. Use `docker` directly, not `docker compose`: compose re-parses `docker-compose.yml`, needs every secret in shell env and aborts with `CLOUDFLARE_API_TOKEN must be declared`. `-it` allocates a pseudo-TTY so the script's `read -s` actually suppresses echo during the paste:

   ```bash
   docker exec -it projekt-manager-backup-1 load-backup-key
   ```

3. The script prompts with `read -s` ("Paste the backup identity, finish with Ctrl-D:"). Paste the clipboard contents, press Enter, then Ctrl-D. The script:
   - Validates the destination is a tmpfs mount, the paste parses as an `age` identity (`age-keygen -y` round-trip), and its recipient matches `BACKUP_AGE_RECIPIENT`.
   - Writes the identity to `/run/backup-key/identity` (tmpfs, mode 0400, owned by `postgres` UID 70).
   - Unsets its own buffer before exit (no secure memory wipe).

4. Verify the key is loaded without exposing it:

   ```bash
   docker exec projekt-manager-backup-1 \
     test -s /run/backup-key/identity && echo "backup key loaded"
   ```

   The next cron tick picks it up: `meta_backup_status.lastDrillAt` advances, `lastDrillOk = true`, the badge flips green.

5. **After every VPS reboot or container recreate, the key is gone.** Reload by repeating steps 2–3. Until you do, Tier 2 is skipped (not failed — [AC-168](../../spec/verification.md#1522-backup-and-recovery)), but the badge turns amber ("Drill-Schlüssel neu laden") after the staleness threshold **[C]**.

**Never** write the identity to any path other than `/run/backup-key/identity`. Specifically: not to a bind mount, not to `/opt/projekt-manager`, not to an env var in `secrets.env.age`, not to `docker compose exec backup sh -c 'echo ... >'`. A persisted copy on the VPS disk defeats the entire threat model ([AC-175](../../spec/verification.md#1522-backup-and-recovery)).

## Triggering a drill manually

The backup image's `node /app/dist/server/backup-runner.js drill` subcommand runs the same code path the in-container croner schedule fires — so an operator can trigger a one-shot drill without waiting for the next scheduled tick. Common reasons: verifying a freshly-loaded backup key, reproducing a failure seen in the scheduler logs, closing "Drill: noch nie ausgeführt" immediately after setup.

On the VPS, as `deploy`:

```bash
docker exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js drill
```

Expected `msg` of the JSON line on stdout:

- `backup-drill-ok` — full Tier 2 round-trip succeeded. `meta_backup_status.lastDrillAt` advanced and `lastDrillOk` is true.
- `backup-drill-skipped`, `reason` `key-absent` — no identity at `/run/backup-key/identity`. Load the key via [§Loading](#loading-the-backup-key-on-the-vps) and retry. Skip is not a failure ([AC-168](../../spec/verification.md#1522-backup-and-recovery)), so the status row is not mutated.
- `backup-drill-failed` — something between download, decrypt, and verify broke; `error_message` says what. `lastDrillOk=false`, `lastDrillError` carries the cue, and the badge shows red `Drill: fehlgeschlagen`; see [troubleshooting.md](troubleshooting.md).

> A drill verifies the **latest** backup. After a deploy that adds a table, no existing dump has it yet, so the drill fails (`verify: Failed query: ... FROM "<new_table>"`) until a backup runs against the new schema. Take one `run`, then re-run `drill` to clear the red badge:
>
> ```bash
> docker exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js run
> ```

Scheduled backups start on the hour, each followed by its drill. Start a manual `run` or `drill` about a quarter past: a parallel one also needs memory and disk space, and the slower one's status overwrites the faster one's.

If a manual `run` or `drill` was killed, restart the container and load the key again: only its start deletes what the run left ([AC-914](../../spec/verification.md#1522-backup-and-recovery)).

## Monthly operator-workstation drill

Tier 2 in-container drills exercise encrypt → upload → download → decrypt against the VPS-side `age` binary and the real bucket. They never exercise the workstation side of a DR: the workstation's `age`, a pasted custody copy of the backup identity, and the way [a restore](recovery.md) fetches and checks the backup. This drill runs exactly that way.

**Procedure:** [operator scripts' prerequisites](../index.md#operator-scripts); then, from the repo checkout:

```bash
scripts/ops/drill-backup.sh   # newest backup; --ts <timestamp> for another; paste the backup identity
```

It keeps nothing; no production changes. It ends with a `Record:` line — dump timestamp, pass or the failed stage (`fetch`, `decrypt`, `verify`), workstation `age --version`, image tag. Record it per [Operations record](../index.md#operations-record), with any failure's reason.

Cadence: first working day of each month. A missed month is not a failure — run it as soon as noticed.

## Restore on staging, twice a year

The other drills check the backup. This one checks the runbook, and keeps the operator in practice.

1. On staging, upload a photo and issue an invoice, so that something is newer than the last backup.
2. Delete the database, on the staging VPS only:

   ```bash
   docker exec projekt-manager-db-1 dropdb -U pm --force projekt_manager
   ```

3. Restore with nothing but [recovery.md](recovery.md).
4. Check: photo and invoice are in the folder the script names, and the next invoice gets a new number.
5. Record the duration and what was unclear per [Operations record](../index.md#operations-record). Fix what was unclear in the runbook.

Cadence: January and July.
