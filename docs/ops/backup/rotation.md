# Layer 2 Backup — Credential Rotation

Rotate the backup storage key, the age key pair, or both. A planned operator procedure — not retention rotation (retention is linear and provider-managed; see [overview.md](overview.md)).

When: a suspected leak, staff handover, or yearly.

Older dumps stay readable only with the age identity they were encrypted to.

## Procedure

From the workstation, as `deploy` ([Operator scripts](../index.md#operator-scripts)).

1. **Issue a new backup storage key.** [setup.md §1.2](setup.md#12-create-the-backup-storage-key). The old key keeps working until step 6.
2. **Rotate the age key pair.** Required while `BACKUP_AGE_RECIPIENT` is a legacy X25519 key — the deploy pre-flight rejects it. A key-only rotation skips steps 1 and 6. Otherwise optional: do it if the password-manager entry or a custody copy is suspected compromised, the operator workstation was lost, or on a slower cadence than the backup storage key.

   Cost: older dumps encrypted to the old recipient become unreadable by the new identity. Options:
   - **Accept the gap.** Old dumps expire under [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention); until then a restore from one needs the retired identity ([Key custody](../index.md#key-custody)). Note the destroy date in the retired entry: rotation day plus the total retention. On that date, once `daily/` lists nothing older than the rotation, destroy the retired identity and every custody copy.
   - **Re-encrypt the lock window.** For each still-locked old object: download, `age -d` with the retired identity in a [working file](../index.md#working-file), `age -r <new-recipient>`, re-upload under a new timestamped key. Labour-intensive; skip unless the old identity is confirmed compromised.

   To rotate: a new identity per [Key custody § New identity](../index.md#new-identity) (`-pq`), in a new password-manager entry. Mark the old entry "retired, read-only", with its destroy date.

3. **Push the new values to the VPS** with one [`edit-secrets.sh`](../manual-deploy.md#rotate-a-secret) run from the workstation checkout. Its `secrets.env.age.prev` is step 5's rollback; a second run would replace it.
   - **Key only:** derive the recipient from the new entry — paste it, Enter, Ctrl-D; expect `1959 age1pq1…` — and set it, in the same shell. The second line runs only on a post-quantum recipient; interrupted mid-paste, `stty echo`:

     ```bash
     stty -echo; r="$(/usr/bin/age-keygen -y)"; stty echo; echo "${#r} ${r:0:8}"
     [ "${#r}" -eq 1959 ] && scripts/ops/edit-secrets.sh --set "BACKUP_AGE_RECIPIENT=$r"
     ```

   - **Backup storage key (and the recipient):** `BACKUP_STORAGE_SECRET_KEY`. `scripts/ops/edit-secrets.sh` opens the editor; typed there, the secret stays out of shell history. The recipient from the new entry per the [recipient check](../index.md#working-file). The new `keyId`: `BACKUP_STORAGE_ACCESS_KEY` in the VPS `.env`.

4. **Redeploy.** Rerun [setup.md §4](setup.md#4-first-deploy). It asks for the binary keyring, then the backup identity: after a key rotation, the **new** entry.
5. **Sanity-check.** Run the monthly drill per [drills.md § Monthly drill](drills.md#monthly-operator-workstation-drill) against a backup newer than the rotation — an older dump fails against a new identity. Make one rather than wait:

   ```bash
   ssh hetzner docker exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js run
   scripts/ops/drill-backup.sh
   ```

   Drill fails: restore the previous `secrets.env.age` ([§ Rotate a secret](../manual-deploy.md#rotate-a-secret), rollback) and the old `keyId` in `.env` — the old key still works — and investigate. Not after replacing an X25519 key: the pre-flight rejects the old file, so fix forward.

6. **Revoke the old key** once the drill passes. Master key; prompts:

   ```bash
   b2 account authorize
   b2 key delete <oldKeyId>
   b2 account clear
   ```
