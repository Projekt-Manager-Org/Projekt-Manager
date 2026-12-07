# Layer 2 Backup — Setup

End-to-end provisioning for a fresh VPS. Credential rotation reuses §1.4, §2, §4 — the dedicated walkthrough lives at [rotation.md](rotation.md). Design rationale: [ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md). Concept map: [overview.md](overview.md).

## Prerequisites

**Operator workstation:**

- Shell with `age`, `age-keygen` ([CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements)), `ssh`, `wg-quick` (or `wg` + a platform-native WireGuard client), `docker` + `docker compose` plugin, `aws` CLI (or `rclone` — §4 uses `aws` examples; the container image does not ship aws), `jq`. Debian/Ubuntu: `sudo apt install awscli jq`. §3 runs an [operator script](../index.md#operator-scripts).
- Repo checked out locally: `git clone git@github.com:Projekt-Manager-Org/Projekt-Manager.git`.
- WireGuard peer config imported and active ([wireguard-setup.md](../wireguard-setup.md)).
- Password manager entries for: the R2 API token, the age private identity (backed up outside the system — see §2), the `secrets.env.age` passphrase.

**VPS:**

- Provisioned per [server-setup.md](../server-setup.md) — Docker Engine, `age`, `deploy` user, repo cloned at `/opt/projekt-manager`.
- `docker compose` stack is running (`app`, `db`, `storage`, `storage-init`, `caddy`).
- `/opt/projekt-manager/secrets.env.age` exists and is decryptable with the known passphrase.

**Cloudflare:**

- Account with R2 enabled. Billing set up (R2 egress is free; storage has a free tier — at current data scale the whole offsite surface fits within the free tier).

Runtime versions are not pinned here — [CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements) owns that.

## 1. Create off-site storage (Cloudflare R2)

### 1.1 Create the bucket

1. Cloudflare dashboard → R2 → **Create bucket**.
2. Name: `projekt-manager-backups` (exact — the backup script reads this literal via env per ADR-0020).
3. Location hint: **EEUR** (Eastern Europe).
4. Click **Create bucket**.

### 1.2 Configure retention (bucket lock)

R2 does not offer native object versioning or S3 Object Lock Compliance Mode. A bucket lock rule over timestamped filenames gives us the practical immutability window ([ADR-0020 §Alternatives](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#alternatives-considered)) — within the window, no destructive op on locked-prefix keys succeeds via the data-plane S3 token. Scope the rule to the `daily/` prefix — the `status/latest.json` mirror is overwritten every cycle and must stay outside the lock, or the mirror freezes at its day-1 value. The rule UI exposes Rule Name, Prefix, Retention period; there is no Compliance/Governance mode toggle.

Let **D** be the immutable-window value from [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention).

1. Open the bucket → **Settings** → **Object lock rules** → **Add rule**.
2. **Rule name:** any descriptive label (e.g. `Lock daily backups`). **Rule scope prefix:** `daily/` (not empty). **Retention period:** D days. **Enabled:** on.
3. **Save**.

### 1.3 Configure deletion (lifecycle rule)

Lifecycle applies bucket-wide. The `status/latest.json` mirror is idempotent under delete — the next backup cycle rewrites it — so no narrower scope is needed.

Let **N** be the total-retention value from [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention).

1. Bucket → **Settings** → **Lifecycle rules** → **Add rule**.
2. Name: `delete-after-N-days` (substitute the actual N). Prefix scope: all objects. Action: **Delete objects** N days after upload.
3. **Save**.

Effective behaviour: `daily/*` objects are immutable for the immutability window and are eventually deleted by the lifecycle rule; the `status/latest.json` mirror is overwritten every cycle and harmlessly re-created on the first run after any lifecycle delete. Retention is linear — no weekly or monthly prefixes, no promotion logic. Canonical values and rationale: [ADR-0020 §Retention](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention).

### 1.4 Create the API token

Must be created through the R2 dashboard — not Profile → API Tokens. Only the R2-dashboard flow emits S3-compatible Access Key ID + Secret Access Key; a general-purpose account token with R2 permissions added does not, and pasting anything else into `R2_SECRET_ACCESS_KEY` produces a `SignatureDoesNotMatch` at the next backup. Keep this token R2-only — do not co-locate zone/DNS permissions on it; those belong on `CLOUDFLARE_API_TOKEN` per [dns-setup.md](../dns-setup.md).

1. Cloudflare dashboard → **R2 Object Storage** → **{ } API** (top-right) → **Manage API tokens** → **Create Account API token**.
2. Permissions: **Object Read & Write**.
3. Specify bucket: **Apply to specific buckets only** → select `projekt-manager-backups`. No token TTL.
4. **Create Account API Token**. Capture immediately (these values appear once):
   - Access Key ID
   - Secret Access Key
   - Endpoint URL (form: `https://<accountid>.r2.cloudflarestorage.com`)
5. Paste all three into the password manager. The values feed §3.

## 2. Generate the age key pair

The private identity is the root of the recovery chain — long-lived private key material, reversible only by discarding the ciphertext it protects. Generate it on the operator workstation per [Key custody § New identity](../index.md#new-identity). The post-quantum `age1pq1...` recipient it prints is what `BACKUP_AGE_RECIPIENT` takes in §3; the deploy pre-flight rejects any other shape.

Losing the private identity forfeits every Tier 2 drill and every DR restore from encrypted R2 objects ([ADR-0020 §Consequences](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#consequences)). A single compromise invalidates future-read secrecy — rotate via [rotation.md](rotation.md) if suspected.

## 3. Push R2 credentials + recipient to the VPS

Add the Layer 2 keys per [manual-deploy.md § Contents](../manual-deploy.md#contents-of-secretsenvage) — R2 values from §1.4, `BACKUP_AGE_RECIPIENT` from §2 — in the editor per [§ Rotate a secret](../manual-deploy.md#rotate-a-secret); typed there, the secrets stay out of shell history:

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
3. Three R2 objects appear under `projekt-manager-backups`: `daily/<iso>.dump.age`, `daily/<iso>.manifest.json.age`, and `status/latest.json`.
4. Signed in as an owner, the freshness badge in the header turns green — or red `Drill: noch nie ausgeführt` until the first Tier 2 drill runs, which is expected until the backup key is loaded per [drills.md](drills.md).

Sanity-check the status mirror from the operator workstation, using the new token. The bucket is private — unsigned calls return 401, so every fetch is signed:

```bash
AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
AWS_DEFAULT_REGION=auto \
  aws s3 cp "s3://projekt-manager-backups/status/latest.json" /tmp/latest.json \
  --endpoint-url "$R2_ENDPOINT"

jq '.' /tmp/latest.json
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
