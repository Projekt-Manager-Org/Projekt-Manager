# Binary Attachment Key — Setup

End-to-end provisioning for a fresh VPS. Rotation has its own walkthrough: [rotation.md](rotation.md). Design rationale: [ADR-0024](../../adr/0024-binary-attachment-e2e-encryption.md). Concept map: [overview.md](overview.md).

## Prerequisites

**Operator workstation:**

- Shell with `age`, `age-keygen` ([CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements)), `ssh`, `wg-quick` (or `wg` + a platform-native WireGuard client), `docker` + `docker compose` plugin. §3 runs an [operator script](../index.md#operator-scripts).
- Repo checked out locally: `git clone git@github.com:Projekt-Manager-Org/Projekt-Manager.git`.
- WireGuard peer config imported and active ([wireguard-setup.md](../wireguard-setup.md)).
- Password manager for the binary `age` private identity (created in §2) and the `secrets.env.age` passphrase.

**VPS:**

- Provisioned per [server-setup.md](../server-setup.md) — Docker Engine, `age`, `deploy` user, repo cloned at `/opt/projekt-manager`.
- Backup drill identity already provisioned ([docs/ops/backup/setup.md](../backup/setup.md)) — the binary identity is the second of the two operator-loaded keys.
- `docker compose` stack is running (`app`, `db`, `storage`, `storage-init`, `caddy`, `backup`).
- `/opt/projekt-manager/secrets.env.age` exists and is decryptable with the known passphrase.

Runtime versions are not pinned here — [CONTRIBUTING.md § Runtime Requirements](../../../CONTRIBUTING.md#runtime-requirements) owns that.

## 1. Confirm app-service tmpfs and boot probe

The `app` service must mount a tmpfs at the binary-identity path. Without it, `scripts/binary-key/load-binary-key.sh` refuses to write (mirrors the backup `load-drill-key.sh` invariant — see [scripts/backup/load-drill-key.sh](../../../scripts/backup/load-drill-key.sh) for the precedent). The boot probe in the `app` process refuses to start the container without the identity loaded.

Verify the compose definition before generating the key — a missing tmpfs directive turns step 4 into a deploy failure.

```bash
grep -A2 'binary-key' /opt/projekt-manager/docker-compose.yml
```

Expected: a `tmpfs:` entry under `services.app` of the form `/run/binary-key:mode=0700,uid=1001,gid=1001` (uid/gid match the `app` user pinned in the Dockerfile so the boot probe can read and the loader can write without a privilege override), and a `BINARY_AGE_RECIPIENT` reference under `services.app.environment`. If either is missing, the compose file regressed — fix before proceeding.

## 2. Generate the age key pair

The private identity is the root of the binary recovery chain. Lost private identity = unrecoverable customer deliverables (binaries are work-product, not recovery artifacts — [ADR-0024 §Consequences](../../adr/0024-binary-attachment-e2e-encryption.md#negative)). Generate it on the operator workstation per [Key custody § New identity](../index.md#new-identity), with `-pq=false`. The `age1...` recipient it prints is what `BINARY_AGE_RECIPIENT` takes in §3. Without an off-system copy, losing the password-manager entry makes every customer binary on B2 unreadable forever.

## 3. Push the recipient to the VPS

The VPS needs the public recipient in `secrets.env.age` (the variable lives there, alongside `BACKUP_AGE_RECIPIENT`, per [secrets.manifest.txt](../../../secrets.manifest.txt)), and `BINARY_AGE_RETIRED_RECIPIENTS` declared — empty until the first [rotation](rotation.md); `scripts/deploy.sh` refuses a `secrets.env.age` without it. Per [manual-deploy.md § Rotate a secret](../manual-deploy.md#rotate-a-secret), with the recipient from §2:

```bash
scripts/ops/edit-secrets.sh --set BINARY_AGE_RECIPIENT=age1… --set BINARY_AGE_RETIRED_RECIPIENTS=
```

## 4. First deploy

The deploy picks up the new env values and starts the `app` service with the boot probe enabled. The probe blocks on `/run/binary-key/identity` being non-empty — so the **first** post-deploy start will fail until §5 loads the identity. That is expected; the failure window is the time between `docker compose up -d` and the first successful `load-binary-key` invocation.

You are about to cycle the running stack; `db`, `storage`, `caddy`, and `backup` survive the pull, the `app` container is recreated.

SSH to the VPS as the admin user:

```bash
sudo -u deploy /opt/projekt-manager/scripts/deploy.sh
```

`scripts/deploy.sh` decrypts `secrets.env.age`, exports all keys (including the new `BINARY_AGE_RECIPIENT`) into the compose env, pulls the pinned image, `docker compose up -d`, and polls `/api/health` ([manual-deploy.md](../manual-deploy.md)).

The `app` container will fail its first `/api/health` probe — the boot gate is waiting on the identity. `scripts/deploy.sh` should auto-prompt for the binary-identity paste (mirrors the backup deploy auto-prompt in [docs/ops/backup/drills.md § Loading](../backup/drills.md#loading-the-drill-key-on-the-vps)). If it does, follow [load.md § The paste](load.md#the-paste); if it skips the prompt (deploy script regression), invoke the loader manually per [load.md § Standalone reload](load.md#standalone-reload).

## 5. Load the identity

See [load.md](load.md). After the paste, `scripts/deploy.sh` re-polls `/api/health`; a green response means the boot probe accepted the loaded identity. The stack is now serving.

First-run expectations:

1. `app` container is `Up` and `scripts/smoke-app-health.sh projekt-manager-app-1` passes (no Docker healthcheck — `docker ps` shows only `Up`).
2. The Service Worker registers on the next browser load of the SPA (`navigator.serviceWorker` in DevTools shows it as `activated`).
3. A test upload via the UI lands at B2 as `application/octet-stream` opaque ciphertext (verify with the B2 console or a signed `aws s3 head-object` against the key).
4. The same upload renders correctly in the gallery — the SW intercepts the synthetic origin, fetches the DEK, decrypts, serves plaintext bytes.

First-run failure modes are catalogued in [troubleshooting.md § First-deploy failure modes](troubleshooting.md#first-deploy-failure-modes).
