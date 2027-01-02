# Manual Deploy

Pull-based deploy over WireGuard per ADR-0012. CI builds and pushes the image to GHCR; the operator pulls it onto the VPS.

```
PR opened -> CI docker (build+scan+smoke) -> publish -> GHCR (sha-<pr-tip>, <branch-slug>)
                                                  |
merge queue (commit C)   -> CI docker + publish -> GHCR (sha-<C>)
C lands on main          -> CI promote        -> GHCR (main -> sha-<C>)
                         -> CI scan           -> every deployed image at C (Trivy + Grype)
                                                  |
operator (over WireGuard):                        v
  ssh hetzner -> /opt/projekt-manager/scripts/deploy.sh [ref]
    -> git fetch
    -> refuse unless the SHA's push run is green (scripts/ops/deploy-ci-gate.sh)
    -> checkout SHA
    -> refuse on Docker pin drift (scripts/ops/docker-converge.sh --check)
    -> decrypt secrets.env.age (age passphrase prompt)
    -> docker compose pull app backup db + up -d (deploy profiles)
    -> binary keyring paste (load-binary-key, when /run/binary-key/identity is empty)
    -> smoke test /api/health (60s timeout)
    -> health through Caddy from the host (120s timeout)
    -> backup identity paste (load-backup-key, when /run/backup-key/identity is empty)
```

Every commit the merge queue lands has `sha-<commit>` from its queue run, and `promote` only moves `main` onto it (~30s, no rebuild), and only while that commit is still the head of `main`. A commit no queue run named, or one whose image set retention reaped, has none; `promote` then rebuilds through the same composite action: ~5 min, with a `::warning::` in the run log. A PR run's `sha-<pr-tip>` (or a dispatch's) is for deploying a branch; nothing promotes it. See ADR-0011 §"Build once, promote on merge" for the full topology.

Have the backup identity's password-manager entry at hand before invoking the deploy — when the backup container was recreated by the deploy, the script will prompt to paste the age private identity into the container's tmpfs (AC-175). See [backup/drills.md](backup/drills.md) for the threat model.

## Preconditions

| Requirement                                     | Verify                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `/opt/projekt-manager` is a git clone           | `git -C /opt/projekt-manager remote -v`                           |
| `age` installed                                 | `command -v age`                                                  |
| `curl`, `jq`, `logger` installed                | `command -v curl jq logger`                                       |
| `deploy` can pull from GHCR                     | `docker pull ghcr.io/projekt-manager-org/projekt-manager:main`    |
| `secrets.env.age` exists, owned `deploy:deploy` | `ls -l /opt/projekt-manager/secrets.env.age`                      |
| `deploy` SSH limited to WireGuard               | `grep -vcE '^restrict,(pty,)?from=' ~/.ssh/authorized_keys` → `0` |
| `deploy` can fetch from origin                  | `git -C /opt/projekt-manager fetch --dry-run origin`              |

## Deploy

`deploy.sh` is the **only** supported deploy path. It runs a non-destructive preflight (`deploy-preflight-cli.ts`) in a throwaway `docker run --rm` container — env validation, takeout staging directory not in memory, storage reachability/verb/bucket-safety probes — **before** `docker compose up` recreates anything. A bare `docker compose up` skips that gate: an invalid `.env` (development database password, weak bootstrap password, malformed VAPID or storage credentials, drifted bucket config) then crash-loops the recreated container _after_ the previous good replica is already gone.

```bash
# Deploy origin/main (default)
/opt/projekt-manager/scripts/deploy.sh

# Deploy a topic branch built via the operator's manual CI dispatch
# (gh workflow run ci.yml --ref <branch> — escape hatch; a PR publishes the same tags)
/opt/projekt-manager/scripts/deploy.sh origin/fix/some-slug

# Deploy a specific SHA (rollback)
/opt/projekt-manager/scripts/deploy.sh <sha>

# Past the CI check (§ CI check)
/opt/projekt-manager/scripts/deploy.sh --override-ci-check "<reason>" <ref>

# From the workstation, as deploy (Operator scripts in index.md): quote the
# whole remote command — the VPS shell parses it again, and a "#" in the
# reason would start a comment there, dropping the ref after it
ssh -t hetzner '/opt/projekt-manager/scripts/deploy.sh --override-ci-check "<reason>" <ref>'
```

It asks for up to three secrets, each under a heading that names it: the passphrase of `secrets.env.age`, then, each only when its tmpfs is empty (the deploy recreated the container), the binary keyring and the backup identity.

The script: fetches origin, refuses unless CI passed the SHA ([§ CI check](#ci-check)), checks it out, refuses if the host drifted from the Docker pins (`scripts/ops/docker-converge.sh --check`), decrypts `secrets.env.age` into the shell env (capture-then-`eval`; no plaintext file — Docker still keeps the values in the container config, [ADR-0012](../adr/0012-manual-pull-based-deploy-over-wireguard.md)), sets `APP_IMAGE_TAG=sha-<sha>`, runs `docker compose pull app backup db && docker compose up -d` under the deploy profiles (`scripts/lib/deploy-compose.sh`, shared with the nightly inventory scan) — `db` carries the new tag too, so every deploy restarts Postgres (up to 60 s to stop) — prompts for the binary keyring via `load-binary-key` when the app container's tmpfs is empty, polls `/api/health` for 60s, reloads Caddy, polls `https://$DOMAIN/api/health` through Caddy from the host for 120s (`scripts/smoke-caddy-health.sh`), and — when the backup container's tmpfs is empty — prompts the operator to paste the age private identity into `/run/backup-key/identity` via the existing `load-backup-key` tool (no key persisted to disk). A failed or skipped paste warns but does not abort the deploy; reload manually with `docker exec -it projekt-manager-backup-1 load-backup-key`.

It refuses when `.env` lacks a key that `.env.production.example` sets, and warns when `.env` sets one the example does not name. To set an optional key, uncomment its line in place, and only if the value differs from the default.

Finally — only after the stack is verified healthy — it garbage-collects superseded images. App/backup layers are `node_modules`-heavy (thousands of tiny files) and accumulate one image-set per deploy, exhausting inodes long before disk bytes if left unbounded. Retention is count-based: it keeps the most-recent `DEPLOY_IMAGE_RETENTION` (default `3`) tags per repo image — current + 2 rollback targets — and prunes BuildKit cache older than `DEPLOY_BUILD_CACHE_MAX_AGE` (default `168h`). GC runs last and is failure-tolerant; a reclaim hiccup never fails an already-successful deploy.

## CI check

`deploy.sh` requires the target SHA's `push` run on `main` to be green: that run scanned every image this deploy would run, at that commit. A red, unfinished or missing run refuses, and so does an API that does not answer.

`--override-ci-check "<reason>"` deploys anyway and logs to the journal, readable by the admin user: `sudo journalctl -t projekt-manager-deploy`. It is needed for:

- **Commits with no push run of their own:** batch-intermediate, evicted and feature-branch SHAs.
- **`docker-bump.sh`:** a PR branch has no push run, so it always passes the flag.
- **Emergencies:** a red run or an unreachable API. For a red run, triage (fix or dated waiver) is the normal path.

Open `ci-red` issues only warn: a red nightly flags an advisory against what `main` already runs, and blocking would stop a fix deploy without reducing exposure. The next merge's push run scans the same images, so an untriaged advisory blocks from that commit on.

The check runs from the script already on the host, before the checkout: a refusal leaves the tree alone, and an older target cannot skip it. The first deploy after this check lands still runs the old script, so it goes unchecked.

## How upgrades reach the VPS

`deploy.sh` covers everything except the Docker engine itself.

| Layer                                                    | How                                                                                                                                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App / backup / db (npm, app code, Node, Alpine packages) | CI builds + pushes to GHCR per commit SHA → `deploy.sh` pulls + recreates containers                                                                                                                    |
| Caddy (`docker/caddy/Dockerfile`)                        | `deploy.sh` runs `docker compose build caddy` — Docker's layer cache makes it near-free when nothing changed. The runtime is the static binary on `scratch`, so the cache cannot hold stale OS packages |
| Docker engine + Compose plugin (host)                    | Manual converge per host; `deploy.sh` refuses on drift → [server-setup.md § Upgrading pinned versions](server-setup.md#upgrading-pinned-versions)                                                       |

**When:** an open **Deploy pending** issue means a merged `deploy-asap` change is not running yet: deploy, [verify](#verify-a-deploy), close it ([dep-management.md § Deploy urgency](dep-management.md#deploy-urgency)).

## Rollback

Same as forward-deploy with an older SHA:

```bash
git -C /opt/projekt-manager log --oneline -20   # find good SHA
/opt/projekt-manager/scripts/deploy.sh <sha>
```

The image must still exist, and **both** copies are now bounded:

| Where    | Keeps                                                                                                                                                                      |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The host | the last `DEPLOY_IMAGE_RETENTION` (default 3) tags per repo image — a rollback in range skips the pull                                                                     |
| GHCR     | `main`, the newest **5** `sha-` versions on `main`, open PR heads, anything under **24 h** ([ADR-0011 § Retention](../adr/0011-build-images-in-ci-distribute-via-ghcr.md)) |

Beyond the host window, `compose pull` re-fetches from GHCR. Beyond the GHCR window the tag is gone — use forward-rollback: `git revert` on the operator machine, push, wait for CI, redeploy.

**Across a Docker pin bump** `deploy.sh` refuses: the older SHA carries other pins than the host runs. For an app-only rollback, use forward-rollback (`git revert` the app change). Reverting Docker itself: [server-setup.md § Upgrading pinned versions](server-setup.md#upgrading-pinned-versions), step 5.

**A reaped tag does not block a rollback the host can already serve.** `deploy.sh` pulls `--policy missing`, so an image still in the host cache is used as-is and the registry is never consulted. Measured 2026-09-04: of the three image-sets the host kept, two were already gone from GHCR and unusable under an unconditional pull; the third held only on a `GHCR_KEEP_EXTRA` pin, since removed. List what is actually available to roll back to:

```bash
docker images --format '{{.Tag}}' ghcr.io/projekt-manager-org/projekt-manager
```

**A failure at or after `docker compose up -d`** (the `up -d` itself, the keyring paste, a health smoke, the Caddy reload) can leave the new version, or part of it, running: some or all old containers are already replaced. Roll back as above, to the last SHA that deployed healthy (`git -C /opt/projekt-manager reflog -5` lists the recent targets), or fix forward. For a missed keyring paste: `docker exec -it projekt-manager-app-1 load-binary-key`.

## Verify a deploy

On the VPS, as `deploy`. Use `docker` directly, not `docker compose`: compose re-parses `docker-compose.yml`, needs every secret in shell env and aborts with `CLOUDFLARE_API_TOKEN must be declared`.

```bash
# Running commit: the app image tag (HEAD is the last deploy target, even a refused one)
docker inspect --format '{{.Config.Image}}' projekt-manager-app-1

# Container status
docker ps --filter name=projekt-manager-

# Direct health check (bypasses Caddy)
docker exec projekt-manager-app-1 \
  node -e "fetch('http://'+require('os').hostname()+':3000/api/health').then(r=>process.exit(r.ok?0:1))"

# From WireGuard client (end-to-end with TLS)
curl -sS https://${DOMAIN}/api/health
```

## Secrets

### Contents of `secrets.env.age`

Shell `KEY='value'` format; the keys are listed in [secrets.manifest.txt](../../secrets.manifest.txt) — `deploy.sh` refuses a file missing one. Three required Layer 1 secrets (app + storage + TLS), three optional Layer 1 secrets (push, extraction, outside alarm), two Layer 2 secrets (offsite backup — ADR-0020; backup storage key from [backup/setup.md §1.2](backup/setup.md#12-create-the-backup-storage-key), age recipient from [§2](backup/setup.md#2-generate-the-age-key-pair)):

Layer 1 (required):

- `POSTGRES_PASSWORD` — generate with `openssl rand -hex 24`. Never use `/`, `#`, `?` or `%`: they break the database URL.
- `STORAGE_SECRET_KEY` — the `applicationKey` half of the B2 app key (created via `b2 key create … readFiles,writeFiles,listFiles`; see [object-storage-provisioning.md § App key](object-storage-provisioning.md)). The matching `keyId` is `STORAGE_ACCESS_KEY` in plain `.env`.
- `CLOUDFLARE_API_TOKEN`

Layer 1 (optional):

- `OPENROUTER_API_KEY` -- LLM extraction (ADR-0016); declare it empty when the feature is unused. Set the OpenRouter account to "ZDR only" ([ADR-0016](../adr/0016-llm-email-extraction-via-server-proxied-openrouter.md#decision)).
- `VAPID_PRIVATE_KEY` -- Web Push signing key (ADR-0023). Generate once with `npx web-push generate-vapid-keys --json` and keep the `privateKey` value stable across deploys (rotating invalidates every browser subscription). The matching public key is derived at startup. Unset = push dispatch is a no-op, UI shows "nicht konfiguriert". `VAPID_SUBJECT` (e.g. `mailto:admin@<your-domain>`) is non-secret and lives in the plain `.env` next to `DOMAIN`.

- `ALARM_PING_URL` -- the alarm service's address with the ping key ([outside-alarm.md](outside-alarm.md#4-connect-the-server)); declare it empty when the alarm is unused. Whoever has it can report a dead server as good.

Layer 2 (required — without them the app refuses to start, [AC-774](../spec/verification.md#1522-backup-and-recovery)):

- `BACKUP_STORAGE_SECRET_KEY` -- the backup storage key's `applicationKey`. Its `keyId` (`BACKUP_STORAGE_ACCESS_KEY`) and the bucket (`BACKUP_STORAGE_BUCKET`) are in plain `.env`.
- `BACKUP_AGE_RECIPIENT` -- PUBLIC recipient only, for backup encryption at rest. The matching age identity is operator-held ([Key custody](index.md#key-custody)), never on the VPS disk.

Binary attachments (required — ADR-0024):

- `BINARY_AGE_RECIPIENT` -- PUBLIC recipient of the binary keypair ([binary-key/setup.md §2](binary-key/setup.md#2-generate-the-age-key-pair)).
- `BINARY_AGE_RETIRED_RECIPIENTS` -- comma-separated retired recipients; declared empty until the first [rotation](binary-key/rotation.md).

### Rotate a secret

`age` re-encrypts the whole file, so changing one value means writing all of them back. [scripts/ops/edit-secrets.sh](../../scripts/ops/edit-secrets.sh) does that from the workstation ([prerequisites](index.md#operator-scripts)): fetch, decrypt into tmpfs, change, re-encrypt, check the result decrypts, install. Keys and their sources: [§ Contents](#contents-of-secretsenvage).

```bash
scripts/ops/edit-secrets.sh                            # a secret: edit in vim --clean -n
scripts/ops/edit-secrets.sh --set BACKUP_AGE_RECIPIENT=age1…  # a public value; lands in shell history
```

It asks for the passphrase once to decrypt, twice to re-encrypt and once to check, refuses a changed line that is not `KEY='value'`, and prints the changed key names, never values. The file it replaced stays as `secrets.env.age.prev` — only the latest run's. Then redeploy:

```bash
# VPS
/opt/projekt-manager/scripts/deploy.sh
```

Rollback, then redeploy:

```bash
# VPS
mv /opt/projekt-manager/secrets.env.age.prev /opt/projekt-manager/secrets.env.age
```

If Caddy refuses to start with a new `CLOUDFLARE_API_TOKEN` (`API token … appears invalid`), it has logged the value. If that contains the real token, even with a typo around it, create a new one instead of correcting the entry.

`POSTGRES_PASSWORD` needs one more step, also on rollback: Postgres reads it only when it creates its volume. Set the same password in the database, then redeploy right away; until then the running app cannot open new connections:

```bash
# VPS — asks for the password
docker exec -it projekt-manager-db-1 psql -U pm -d projekt_manager -c '\password pm'
```

### Create secrets.env.age

For the first upload, or after a lost passphrase — `edit-secrets.sh` needs the current file and its passphrase. Write every key of [secrets.manifest.txt](../../secrets.manifest.txt) (sources: [§ Contents](#contents-of-secretsenvage)) into a [working file](index.md#working-file), with `vim --clean -n`, then:

```bash
# workstation
age -p -o secrets.env.age "$W/secrets.env"   # the passphrase twice; store it in the password manager
rm -rf "$W"
scp secrets.env.age hetzner:/tmp/
# VPS
install -m 0600 /tmp/secrets.env.age /opt/projekt-manager/
rm /tmp/secrets.env.age
```

### Keep a copy

The secrets are in the password manager, one entry each. Keep `.env` and `secrets.env.age` there as whole files too, next to the passphrase, and replace them after every change: a new server then starts with these two files instead of every value being filled in again.

```bash
# workstation
mkdir -m 700 "$XDG_RUNTIME_DIR/server-files"
scp hetzner:/opt/projekt-manager/.env hetzner:/opt/projekt-manager/secrets.env.age "$XDG_RUNTIME_DIR/server-files/"
# attach both files to the password-manager entry, then:
rm -rf "$XDG_RUNTIME_DIR/server-files"
```

### Passphrase loss recovery

1. Regenerate or re-read each secret from its source:
   - `POSTGRES_PASSWORD` -- a new one, also set in the database ([§ Rotate a secret](#rotate-a-secret))
   - `STORAGE_SECRET_KEY` -- B2 console: re-issue the app key (`b2 key delete <oldKeyId>` then `b2 key create … readFiles,writeFiles,listFiles`) and capture the new `applicationKey`. See [object-storage-provisioning.md § App key](object-storage-provisioning.md).
   - `CLOUDFLARE_API_TOKEN` -- Cloudflare dashboard, scope **DNS Write + Zone Read** on the managed zone (legacy names: `Zone:DNS:Edit` + `Zone:Zone:Read`). See [dns-setup.md § Cloudflare API token scope](dns-setup.md#cloudflare-api-token-scope).
   - `BACKUP_STORAGE_SECRET_KEY` -- the password-manager entry, or a new key per [backup/rotation.md](backup/rotation.md).
   - `VAPID_PRIVATE_KEY` -- the password-manager entry. Do not issue a new one: every user would have to switch push on again on each device.
   - `OPENROUTER_API_KEY` -- the password-manager entry, or a new key from the OpenRouter account; empty if the feature is unused.
   - `ALARM_PING_URL` -- the password-manager entry, or a new ping key ([outside-alarm.md](outside-alarm.md#4-connect-the-server)); empty if the alarm is unused.
   - `BACKUP_AGE_RECIPIENT`, `BINARY_AGE_RECIPIENT`, `BINARY_AGE_RETIRED_RECIPIENTS` -- not affected by passphrase loss: public values, readable from the running containers' env (`printenv`).
2. Rebuild `secrets.env` and upload it per [§ Create secrets.env.age](#create-secretsenvage).
3. Record new passphrase in password manager.

Backup dumps remain decryptable — they are encrypted against `BACKUP_AGE_RECIPIENT`'s keypair, not the `secrets.env.age` passphrase. Losing only the deploy passphrase does not cost backup recoverability.

### GHCR pull credential — none

The packages are public ([ADR-0011 § Image visibility](../adr/0011-build-images-in-ci-distribute-via-ghcr.md)), so `deploy` pulls anonymously. There is no `read:packages` PAT to rotate, and `~deploy/.docker/config.json` should hold no `ghcr.io` entry. On a VPS bootstrapped before 2026-09-04 the old login is still there — clear it once:

```bash
docker logout ghcr.io
```

## Bootstrap (first run on fresh VPS)

```bash
# 1. As the admin user: install age per CONTRIBUTING.md § Runtime Requirements, then
sudo mkdir -p /opt/projekt-manager
sudo chown deploy:deploy /opt/projekt-manager

# 2. From here on as deploy (ssh hetzner: your ssh-config alias, index.md § Operator scripts): clone
git clone https://github.com/Projekt-Manager-Org/Projekt-Manager.git /opt/projekt-manager

# 3. Put the copies of .env and secrets.env.age in place ("Keep a copy" above).
#    No copies: .env per server-setup.md Phase 8, secrets.env.age per "Create secrets.env.age".
#    No GHCR login step — the packages are public.

# 4. First deploy
/opt/projekt-manager/scripts/deploy.sh origin/main

# 5. Prove a cold redeploy works: stop everything, redeploy from scratch.
# `docker stop` bypasses the compose-parse path (no secret interpolation needed)
# and is idempotent — missing/stopped containers just no-op with `|| true`.
docker stop projekt-manager-app-1 projekt-manager-db-1 projekt-manager-caddy-1 projekt-manager-backup-1 2>/dev/null || true
/opt/projekt-manager/scripts/deploy.sh origin/main
```

## Failure modes

| Symptom                                                                | Cause                                                                                                                                                                              | Fix                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git checkout` fails                                                   | Uncommitted changes in working tree                                                                                                                                                | `git status`, reset or stash                                                                                                                                                                                                                 |
| `deploy of <sha> refused`                                              | CI did not pass the SHA, or the API did not answer: [§ CI check](#ci-check). Waiting on a run in progress is enough when it says it has not finished.                              |
| `Docker host does not match the pins`                                  | The target SHA's `docker/host-versions.txt` differs from the host's Docker packages or image store                                                                                 | Deploy a SHA with the host's pins, or converge: [server-setup.md § Upgrading pinned versions](server-setup.md#upgrading-pinned-versions)                                                                                                     |
| `git checkout landed at X, expected Y`                                 | Post-checkout SHA assertion                                                                                                                                                        | Inspect `git status`, clean up                                                                                                                                                                                                               |
| `age: failed to read identity`                                         | Wrong passphrase                                                                                                                                                                   | Retry; verify against password manager after 3 attempts                                                                                                                                                                                      |
| `docker pull` unauthorized                                             | The packages are public, so this is not an expired credential: either visibility was narrowed, or a stale `ghcr.io` entry in `~deploy/.docker/config.json` is being sent.          | `docker logout ghcr.io` and retry; if it persists, check the package visibility on GitHub                                                                                                                                                    |
| `manifest unknown` pulling an old `sha-` tag                           | Retention reaped it. GHCR keeps `main`, the newest 5 `sha-` versions on main, open PR heads, and anything under 24 h old.                                                          | Roll back to a SHA still in the window (`git log -5 origin/main`), or re-run CI on the branch to republish. Host-side, `deploy.sh` also keeps the 3 newest images locally.                                                                   |
| Smoke test timeout (60s)                                               | App container failed or `/api/health` returning 503                                                                                                                                | `docker logs projekt-manager-app-1 --tail=50` (also `-db-1`)                                                                                                                                                                                 |
| `did not return 200 through Caddy`                                     | The app is healthy inside its container, but not through the published port, Caddy or TLS: Caddy down, certificate not issued, or a port-publishing change after a Docker converge | `docker logs projekt-manager-caddy-1 --tail=50`; `docker port projekt-manager-caddy-1`; after a Docker bump, revert per [server-setup.md § Upgrading pinned versions](server-setup.md#upgrading-pinned-versions), step 5                     |
| `no such container` on exec                                            | `docker compose up -d` did not start `app`                                                                                                                                         | `docker ps --filter name=projekt-manager-`; confirm the resolved tag exists in GHCR                                                                                                                                                          |
| `APP_IMAGE_TAG must be set` or `CLOUDFLARE_API_TOKEN must be declared` | Compose parses the full file (and every `:?` gate) before dispatching any verb — trips on `restart`/`logs`/`exec`/`ps`, not just `up`.                                             | Read-only ops: `docker` directly (no parse, e.g. `docker logs projekt-manager-caddy-1`). Any compose verb: re-run `scripts/deploy.sh` — by design the only entrypoint that pins the SHA and sources secrets, so they stay encrypted at rest. |
| First request after deploy 500s with `column "<X>" does not exist`     | Schema baseline edited; live DB still on previous schema                                                                                                                           | Wipe + reseed + sync — see [recover-from-schema-change.md](recover-from-schema-change.md)                                                                                                                                                    |
| `failed to extract layer … no space left on device` mid-pull           | Disk or **inodes** exhausted (`df -i /` near 100%) — pre-GC image buildup, or another filler. The post-deploy GC bounds normal growth.                                             | `df -h / && df -i /`; reclaim with `docker builder prune -af && docker image prune -af` (keeps running images), then re-run the deploy. If inodes stay high, find the hog: `du --inodes -xd1 / \| sort -rn`.                                 |
