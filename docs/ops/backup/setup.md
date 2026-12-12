# Layer 2 Backup — Setup

End-to-end provisioning for a fresh VPS. Credential rotation reuses §1.2, §2, §4 — walkthrough at [rotation.md](rotation.md). Design rationale: [ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md). Concept map: [overview.md](overview.md).

## Prerequisites

**Operator workstation:**

- Shell with `age`, `age-keygen` ([CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements)), `ssh`, `wg-quick` (or `wg` + a platform-native WireGuard client), `docker` + `docker compose` plugin, the `b2` CLI ([object-storage-provisioning.md § App key](../object-storage-provisioning.md#app-key--via-b2-cli)), `jq`. §3 runs an [operator script](../index.md#operator-scripts).
- Repo checked out locally: `git clone git@github.com:Projekt-Manager-Org/Projekt-Manager.git`.
- WireGuard peer config imported and active ([wireguard-setup.md](../wireguard-setup.md)).
- Password manager entries for: the B2 master key, the backup storage key (§1.2), the backup recovery key (§1.3), the age private identity (backed up outside the system — see §2), the `secrets.env.age` passphrase.

**VPS:**

- Provisioned per [server-setup.md](../server-setup.md) — Docker Engine, `age`, `deploy` user, repo cloned at `/opt/projekt-manager`.
- `docker compose` stack is running, binaries on B2 ([object-storage-provisioning.md](../object-storage-provisioning.md)).
- `/opt/projekt-manager/secrets.env.age` exists and is decryptable with the known passphrase.

Runtime versions are not pinned here — [CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements) owns that.

## 1. Create off-site storage (B2)

Own bucket and key in the binaries' B2 account. Endpoint and region follow `STORAGE_*`. Master-key handling: [object-storage-provisioning.md § Master-key handling](../object-storage-provisioning.md#master-key-handling).

<a id="sizing"></a>

| Symbol | Meaning                   | Real deployment                                                                                             | Staging |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------------------------- | ------- |
| `D`    | Compliance lock, days     | [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention) | 1       |
| `N`    | Retention of a dump, days | [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention) | 3       |

### 1.1 Create the bucket

```bash
b2 account authorize   # master key; prompts
B=prmng-backups        # names are global across B2: taken? add a suffix
D=<D>; N=<N>           # sizing table
b2 bucket create --file-lock-enabled \
  --lifecycle-rule "{\"fileNamePrefix\":\"daily/\",\"daysFromUploadingToHiding\":$N,\"daysFromHidingToDeleting\":1}" \
  --lifecycle-rule "{\"fileNamePrefix\":\"status/\",\"daysFromUploadingToHiding\":null,\"daysFromHidingToDeleting\":$D}" \
  "$B" allPrivate
b2 bucket update --default-retention-mode compliance --default-retention-period "$D days" "$B"
```

- Retention cannot be shortened, and File Lock not removed — check `D` before running.
- Every status-mirror rewrite adds a locked version; the `status/` rule deletes old ones after the lock.

### 1.2 Create the backup storage key

```bash
b2 account authorize   # master key; prompts
B=prmng-backups        # §1.1's name
b2 key create --bucket "$B" prmng-backup listFiles,readFiles,writeFiles,readBucketRetentions   # prints <keyId> <applicationKey> once
b2 account clear
```

One password-manager entry: `keyId`, `applicationKey`, the bucket, and `STORAGE_ENDPOINT` / `STORAGE_REGION` from the VPS `.env` — a restore without the VPS has no `.env`. §3 pushes the key to the VPS.

No `deleteFiles`: the backup refuses to start with a key that can destroy versions ([AC-799](../../spec/verification.md#1522-backup-and-recovery)). `readBucketRetentions` lets it check the lock ([AC-800](../../spec/verification.md#1522-backup-and-recovery)).

### 1.3 Create the backup recovery key (read-only)

For a restore [without the VPS](recovery.md#without-the-vps) — never the backup storage key, which can hide dumps:

```bash
b2 account authorize   # master key; prompts
B=prmng-backups        # §1.1's name
b2 key create --bucket "$B" prmng-backup-recovery listFiles,readFiles
b2 account clear
```

Password manager only, not on the VPS: `keyId`, `applicationKey`, plus the §1.2 entry's bucket, endpoint and region. Same pattern as the binaries' [recovery key](../object-storage-provisioning.md#recovery-key-read-only).

## 2. Generate the age key pair

The private identity is the root of the recovery chain — long-lived private key material, reversible only by discarding the ciphertext it protects. Generate it on the operator workstation per [Key custody § New identity](../index.md#new-identity). The post-quantum `age1pq1...` recipient it prints is what `BACKUP_AGE_RECIPIENT` takes in §3; the deploy pre-flight rejects any other shape.

Losing the private identity forfeits every Tier 2 drill and every DR restore from the encrypted dumps ([ADR-0020 §Consequences](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#consequences)). A single compromise invalidates future-read secrecy — rotate via [rotation.md](rotation.md) if suspected.

## 3. Push the values to the VPS

1. `.env` on the VPS: `BACKUP_STORAGE_BUCKET` (§1.1), `BACKUP_STORAGE_ACCESS_KEY` (`keyId`, §1.2). Endpoint and region: nothing to set — compose reuses `STORAGE_*`.
2. `secrets.env.age`: `BACKUP_STORAGE_SECRET_KEY` (`applicationKey`, §1.2), `BACKUP_AGE_RECIPIENT` (§2). In the editor per [§ Rotate a secret](../manual-deploy.md#rotate-a-secret) — typed there, they stay out of shell history:

   ```bash
   scripts/ops/edit-secrets.sh
   ```

## 4. First deploy

Pick up the new env values. This is a normal deploy; the backup service reads the new keys at container start.

You are about to cycle the running stack; the running app/db/storage containers survive the pull, the `backup` container is recreated.

SSH to the VPS as the admin user:

```bash
sudo -u deploy /opt/projekt-manager/scripts/deploy.sh
```

`scripts/deploy.sh` decrypts `secrets.env.age`, exports all keys into the compose env, pulls the pinned image, `docker compose up -d` (which includes the `backup` service), and polls `/api/health` ([manual-deploy.md](../manual-deploy.md)).

> Compose operations outside `scripts/deploy.sh` need both `APP_IMAGE_TAG` and the secrets from `secrets.env.age` in shell env — `app`, `backup` and `db` are gated by `${APP_IMAGE_TAG:?...}`, and every `${POSTGRES_PASSWORD}` / `${CLOUDFLARE_API_TOKEN}` / `${STORAGE_SECRET_KEY}` reference is interpolated eagerly during parse. For the ops patterns in these runbooks, prefer `docker` directly (reads bypass compose parse entirely) or `scripts/deploy.sh` (sources secrets and pins SHA).

After the deploy settles, verify the backup service is healthy. `docker logs` reads the container's log stream without touching compose, so it works from a bare sudo shell:

```bash
sudo -u deploy docker logs projekt-manager-backup-1 --tail=50
```

First-run expectations, in order (next scheduled tick — see [overview.md § Cadence](overview.md#cadence)):

1. The in-process croner schedule inside the `backup` container logs a `backup-runner: schedule: registered backup-weekday next=…` line at startup and a `backup tick` line at the next scheduled hour.
2. A run writes a row into `meta_backup_status` with `lastBackupOk = true` and a fresh `lastBackupAt`.
3. Three objects appear in the bucket: `daily/<iso>.dump.age`, `daily/<iso>.manifest.json.age`, and `status/latest.json`.
4. Signed in as an owner, the freshness badge in the header turns green — or red `Drill: noch nie ausgeführt` until the first Tier 2 drill runs, which is expected until the backup key is loaded per [drills.md](drills.md).

Sanity-check the status mirror from the workstation (`b2 account authorize` with the backup storage key):

```bash
b2 file download "b2://$B/status/latest.json" /tmp/latest.json && jq . /tmp/latest.json
b2 account clear
```

Expected shape (from [data-model.md §5.9](../../spec/data-model.md#59-backup-status)):

```json
{
  "lastBackupAt": "2026-04-17T02:00:12Z",
  "lastBackupOk": true,
  "lastBackupError": null,
  "lastDrillAt": null,
  "lastDrillOk": null,
  "lastDrillError": null,
  "updatedAt": "2026-04-17T02:00:12Z"
}
```

First-run failure modes are catalogued in [troubleshooting.md § First-deploy failure modes](troubleshooting.md#first-deploy-failure-modes).
