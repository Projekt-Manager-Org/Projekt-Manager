# Binary Attachment Key — Troubleshooting and Escalation

When the `app` won't start, the load script rejects the paste, attachments fail to render, or the monthly drill fails.

Concept map: [overview.md](overview.md). Setup / rotation: [setup.md](setup.md), [rotation.md](rotation.md). Recovery from key loss: [recovery.md](recovery.md).

## First-deploy failure modes

Symptoms that appear during or right after [setup.md §4](setup.md#4-first-deploy):

| Symptom                                                                         | Likely cause                                                                                                                                                                    | Fix                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| deploy pre-flight: `App server requires these env vars: … BINARY_AGE_RECIPIENT` | Missing env var in `secrets.env.age`                                                                                                                                            | Re-run [setup.md §3](setup.md#3-push-the-recipient-to-the-vps), redeploy.                                                                                                         |
| `app` container exits with ``binary `age` identity not loaded``                 | Boot probe hit; tmpfs at `/run/binary-key/identity` is empty                                                                                                                    | Run the loader per [load.md § The paste](load.md#the-paste).                                                                                                                      |
| pre-flight rejects `BINARY_AGE_RECIPIENT`                                       | Not a post-quantum `age1pq1…` recipient (1959 characters): the private half, or a legacy X25519 `age1…` key                                                                     | Private half: derive with `age-keygen -y`, then rerun [§3](setup.md#3-push-the-recipient-to-the-vps). X25519 key: rotate per [rotation.md](rotation.md) — it sets both variables. |
| `secrets.env.age is missing keys …: BINARY_AGE_RETIRED_RECIPIENTS`              | `secrets.env.age` predates key rotation support                                                                                                                                 | Add `BINARY_AGE_RETIRED_RECIPIENTS=''` per [setup.md §3](setup.md#3-push-the-recipient-to-the-vps), redeploy.                                                                     |
| pre-flight rejects `BINARY_AGE_RETIRED_RECIPIENTS`                              | An entry that is not a public `age1…` recipient (private key, truncated paste) or a stray comma. A typo that keeps the shape passes here and surfaces as `missing` at the paste | Fix the list with `scripts/ops/edit-secrets.sh --set BINARY_AGE_RETIRED_RECIPIENTS=…` ([§ Rotate a secret](../manual-deploy.md#rotate-a-secret)), redeploy.                       |

## App refuses to start

The boot probe is the most common failure surface — by design ([ADR-0024 §Decision "Boot probe"](../../adr/0024-binary-attachment-e2e-encryption.md#decision)). The probe waits up to 5 minutes for the identity file to appear before giving up; during that window the container is **alive but not serving** (no listener on `:3000`). Past the 5-minute timeout the app exits 1, docker restarts the container per `restart: unless-stopped`, and the wait window starts over — slow restart loop, ~5 min per cycle.

```bash
sudo -u deploy docker logs projekt-manager-app-1 --tail=50
```

Expected progress log line during the wait:

```
binary-identity probe: waiting up to 300s for /run/binary-key/identity (paste via load-binary-key)
binary-identity probe: still waiting for /run/binary-key/identity (30s elapsed, 270s remaining)
```

Expected log line after the timeout (or on a hard failure — perms drift, malformed paste, keyring mismatch):

```
Refusing to start: binary-identity probe failed (ADR-0024) — binary `age` identity not loaded: file at BINARY_AGE_IDENTITY_PATH is absent. ... (probe waited 300s for the file to appear)
```

**Fix:** load the identity per [load.md](load.md). The next poll tick (≤2s) picks it up and the boot continues.

If the log shows a different error class (e.g., `is not a tmpfs mount`), see § Keyring mismatch / tmpfs missing below.

## Keyring mismatch

`load-binary-key` rejects the paste as below. The operator scripts print the same `missing:` / `unlisted:` lines and stop with `the keyring does not match the deployed recipients`; the boot probe logs ( ``binary `age` keyring mismatch: missing the active key / missing a retired key / unlisted key``):

```
ERROR: the pasted keyring does not match BINARY_AGE_RECIPIENT + BINARY_AGE_RETIRED_RECIPIENTS.
       missing:  age1...
       unlisted: age1...
```

- **`unlisted`** — the paste holds a key the deploy doesn't name. Most often the **backup identity** pasted into `load-binary-key` (or the binary keyring into `load-backup-key`) — same shape file, different keypair.
- **`missing`** — a configured key is not in the paste. Missing the active one: the wrong entry, or a copy from before the last rotation. Missing a retired one: the new key alone pasted instead of the keyring, or a keyring not built per [rotation.md § 1](rotation.md#1-mint-the-new-key-and-build-the-keyring).

Derive the recipients from the password-manager entries per the [recipient check](../index.md#working-file), once per entry: the binary entry should give `BINARY_AGE_RECIPIENT` plus every `BINARY_AGE_RETIRED_RECIPIENTS` entry (pipe it through `sort`), the backup entry `BACKUP_AGE_RECIPIENT`. The deployed values:

```bash
sudo -u deploy docker exec projekt-manager-app-1 \
  printenv BINARY_AGE_RECIPIENT BINARY_AGE_RETIRED_RECIPIENTS    # on the VPS
```

If the entry holds the right keys but the deployed values differ, `secrets.env.age` drifted — most likely a rotation updated only one side. Fix it with `scripts/ops/edit-secrets.sh --set` ([§ Rotate a secret](../manual-deploy.md#rotate-a-secret)) and redeploy.

The operator scripts add `That paste holds the backup identity (BACKUP_AGE_RECIPIENT), not the binary keyring.` when the unlisted key is the deployed backup recipient: paste the binary keyring entry instead.

## Tmpfs not a mount

`load-binary-key` rejects the paste with:

```
ERROR: /run/binary-key is not a tmpfs mount.
       Refusing to write the identity to persistent storage.
       Fix: check docker-compose.yml services.app.tmpfs directive.
```

Cause: a `docker-compose.yml` regression dropped or renamed the `tmpfs:` directive on the `app` service. Writing the identity to a non-tmpfs path would persist it to disk — the script refuses on principle.

Fix: inspect and restore the directive on the `app` service. Reference shape (uid/gid 1001 match the `app` user pinned in the Dockerfile — the boot probe and the loader both run as `app` and need to read/write the tmpfs):

```yaml
services:
  app:
    tmpfs:
      - /run/binary-key:mode=0700,uid=1001,gid=1001
```

After the edit, redeploy and retry the paste. If the directive is intact in the file but the mount isn't taking effect, see [docs/ops/backup/drills.md § Loading](../backup/drills.md#loading-the-backup-key-on-the-vps) note about tmpfs stacking on `/run` — the same class of issue applies here.

## Decryption fails for one attachment

A specific attachment renders as the [AC-244](../../spec/verification.md#1526-attachments) "Schlüssel nicht verfügbar" placeholder in the gallery / binary list while others render fine. (Distinct from the [AC-436](../../spec/verification.md#1526-attachments) "Datei fehlt" placeholder which fires when the storage object is absent.)

Three distinct causes, with different remediations:

1. **Wrapped envelope corrupted on the row.** The DB row's `wrappedDek` is malformed or no longer a valid age envelope (e.g., partial DB corruption, an aborted migration that dropped bytes). Rare but recoverable from a Layer 2 backup if the corruption post-dates the most recent good backup. Cross-check the row's `wrappedDek` length against a known-good attachment of similar age:

   ```bash
   sudo -u deploy docker exec projekt-manager-db-1 psql -U pm -d projekt_manager -tAc \
     "SELECT id, octet_length(wrapped_dek) FROM attachments WHERE status='ready' ORDER BY created_at DESC LIMIT 10;"
   ```

   A drastic outlier in `octet_length` is the smoking gun. The object carries its own copy of the envelope — [`scripts/binary-key/recover-objects.ts`](../../../scripts/binary-key/recover-objects.ts) `--key <originalKey>` (usage in its header) decrypts the bytes regardless. Restore the row from Layer 2 backup ([docs/ops/backup/recovery.md](../backup/recovery.md)) — surgical row restore is out of scope, so this is a full-DB restore decision the owner approves.

2. **Wrapped to a key no longer in the keyring.** A retired recipient was dropped from `BINARY_AGE_RETIRED_RECIPIENTS` and the keyring ([rotation.md](rotation.md#what-rotation-does--and-does-not-do): never). Restore it to both and redeploy.

3. **Storage object replaced or missing.** The B2 object at `originalKey` is no longer the ciphertext that was uploaded — overwritten (rare, since the bucket is versioned + lock-protected per [ADR-0022](../../adr/0022-binary-storage-b2-compliance-object-lock.md)), or the key drifted from the row. Indicates a separate incident — investigate via [docs/ops/backup/troubleshooting.md](../backup/troubleshooting.md) escalation patterns and B2 audit logs. Not a binary-identity problem.

If decryption fails for **all** attachments and not just one, see § Drill failure on the workstation below.

## Drill failure on the workstation

The monthly drill ([drills.md](drills.md)) exited non-zero; the index entry's `error` names the cause.

`no identity matched any of the recipients` (unwrap):

- The custody copy you loaded lacks the key the sample is wrapped to. Either it predates the most recent rotation (no active key) or it is corrupted.
- **Action:** test the _other_ custody copies immediately per [recovery.md § Drill-failure escalation](recovery.md#3-drill-failure-escalation). If every copy fails, you are in a custody emergency — extract the in-tmpfs identity per recovery.md before any reboot.

`version-1 object metadata carries no wrapped envelope`, `envelope format unknown`, or an `envelope …` / `body …` parse error: the sample predates self-describing objects (#478) or was not written by the app. Pick a fresh upload.

`AccessDenied` / no versions listed: the recovery key lacks `listFiles` / `readFiles`, or `--since` / `--key` do not match the sample — see [object-storage-provisioning.md § Recovery key](../object-storage-provisioning.md#recovery-key-read-only).

`No upload since <time> yet` keeps coming after the upload finished: the workstation clock runs ahead of the VPS by more than two minutes (`timedatectl` on both). Fix it, rerun.

`No recovered version of <key> since <time>`: the storage clock runs behind; rerun with a fresh upload. Persisting — escalate.

`Unsupported state or unable to authenticate data` (AES-GCM tag): the ciphertext was modified after upload — a separate incident on the bucket; escalate.

## Escalation threshold

If you cannot decrypt the most recent test upload with any custody copy, the binary domain is **broken**. Escalate immediately to the owner — this is the same severity class as Layer 2 escalation in [docs/ops/backup/troubleshooting.md § Escalation threshold](../backup/troubleshooting.md#escalation-threshold), with worse business impact (binaries are deliverables).

Next steps depend on the failure surface:

1. **If every custody copy is gone but the VPS tmpfs has the correct identity** (i.e., the deployed app is still serving uploads/downloads correctly): see [recovery.md § Drill-failure escalation](recovery.md#3-drill-failure-escalation) — extract the tmpfs identity before any reboot.
2. **If the deployed app is also broken** (uploads or downloads failing): the in-tmpfs identity may be wrong or the recipient drifted. Reload from the password-manager entry per [load.md](load.md). If no custody copy matches either, [recovery.md § Burn-and-restart](recovery.md#4-burn-and-restart-all-copies-lost-no-working-tmpfs) is the last-resort path.

## Owner / escalation contact

The project is currently single-operator. The owner (Vladimir) is the escalation contact for every failure class above. Binary-identity loss has worse business impact than backup-key loss — historical attachments are not recoverable from any layer. Treat any custody-related failure as immediate-attention.

Review this section at every staffing change.
