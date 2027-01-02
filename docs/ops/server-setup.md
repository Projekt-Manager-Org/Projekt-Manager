# Server Setup -- Hetzner VPS

## Server

| Property | Value                                 |
| -------- | ------------------------------------- |
| Provider | Hetzner Cloud                         |
| OS       | Ubuntu 24.04 LTS                      |
| Tier     | CX23 (2 vCPU / 4 GB RAM / 40 GB disk) |
| Firewall | Hetzner Cloud Firewall                |

## Accounts

| Account    | Purpose                         | SSH                          | sudo           | docker |
| ---------- | ------------------------------- | ---------------------------- | -------------- | ------ |
| `root`     | Disabled for SSH                | --                           | --             | --     |
| Admin user | Interactive admin               | Personal key                 | Yes (password) | No     |
| `deploy`   | Container ops, operator scripts | Operator key, WireGuard only | No             | Yes    |

Admin credentials in password manager. `deploy` is a system account, no password. Its SSH key serves the [operator scripts](index.md#operator-scripts); docker access makes it root-equivalent, so guard it like the admin key — `restrict` and the WireGuard-only `from=` keep it off the public address.

## SSH hardening

- `PermitRootLogin no`
- `PasswordAuthentication no`
- Key-only auth
- fail2ban: 5 attempts / 10 min / 1 hour ban

## Firewall rules

Two layers: ufw on the host (always present, provider-independent) and the cloud provider firewall (Hetzner Cloud Firewall in this setup). Both enforce the same policy — defense in depth.

| Port  | Protocol | Status | Purpose                             |
| ----- | -------- | ------ | ----------------------------------- |
| 22    | TCP      | Open   | SSH (admin; `deploy` via `wg0`)     |
| 51820 | UDP      | Open   | WireGuard                           |
| --    | ICMP     | Open   | Ping / diagnostics                  |
| 80    | TCP      | Closed | Not needed (DNS-01 ACME)            |
| 443   | TCP      | Closed | Caddy binds only to `wg0` interface |

ICMP is allowed by default in both ufw (`/etc/ufw/before.rules`) and Hetzner Cloud Firewall. No explicit rule needed.

## Network topology

- **VPN:** plain WireGuard (kernel module). Server `wg0` at `10.213.17.1/24`, peers at `10.213.17.10+`. Setup: see [wireguard-setup.md](wireguard-setup.md).
- **Application:** `https://${DOMAIN}`, Caddy bound to `10.213.17.1:443`. Clients join WireGuard and resolve `${DOMAIN}` to `10.213.17.1`.
- **Caddy:** custom xcaddy build (`docker/caddy/Dockerfile`) with `caddy-dns/cloudflare` plugin. DNS-01 ACME via Cloudflare. No public ACME port needed.
- **HTTPS is mandatory** regardless of VPN -- defense in depth (ADR-0008).

## Key file locations

| What                | Where                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Project directory   | `/opt/projekt-manager`                                                                    |
| Non-secret env vars | `/opt/projekt-manager/.env`                                                               |
| Encrypted secrets   | `/opt/projekt-manager/secrets.env.age` (see [manual-deploy.md](manual-deploy.md#secrets)) |
| Deploy GitHub key   | `/home/deploy/.ssh/github_deploy`                                                         |
| Deploy SSH config   | `/home/deploy/.ssh/config`                                                                |
| fail2ban config     | `/etc/fail2ban/jail.local`                                                                |
| rsyslog filter      | `/etc/rsyslog.d/10-projekt-manager.conf`                                                  |

## Software

- Docker Engine + Compose plugin (official repo, pinned versions, apt hold)
- WireGuard (`wireguard-tools`, kernel module)
- `ufw`, fail2ban, `qrencode`, `age`, `unattended-upgrades`
- `curl`, `jq` -- `deploy.sh`'s [CI check](manual-deploy.md#ci-check)
- `python3-boto3` -- the restore side of [sync-dev-to-vps.md](sync-dev-to-vps.md) (`sudo apt-get install -y python3-boto3`)

---

## Provisioning Phases

**Golden rule:** always verify access in a second terminal before changing authentication.

### Prerequisites

- Hetzner Cloud account
- ED25519 SSH keypair
- GitHub repo settings access (for Deploy Key)
- Password manager access

### Phase 1 -- Base OS

1. Create VPS: Ubuntu 24.04, CX23, add SSH key during creation.
2. Configure Hetzner Firewall: allow 22/TCP, block everything else.
3. SSH in as root:
   ```bash
   apt update && apt upgrade -y && reboot
   ```
4. Create admin user:
   ```bash
   adduser <admin-username>
   usermod -aG sudo <admin-username>
   ```
5. Copy SSH key:
   ```bash
   mkdir -p /home/<admin-username>/.ssh
   cp /root/.ssh/authorized_keys /home/<admin-username>/.ssh/authorized_keys
   chown -R <admin-username>:<admin-username> /home/<admin-username>/.ssh
   chmod 700 /home/<admin-username>/.ssh
   chmod 600 /home/<admin-username>/.ssh/authorized_keys
   ```
6. Check that swap is off — the loaded `age` identities live in RAM and must not reach the unencrypted disk ([AC-175](../spec/verification.md#1522-backup-and-recovery), [AC-445](../spec/verification.md#1526-attachments)):
   ```bash
   swapon --show   # expect: no output
   ```
   If it lists a device: `swapoff -a`, then remove its line from `/etc/fstab`. On a server already in use, keys may have reached the swap area: wipe it and treat them as compromised.

**Verify:** `ssh <admin-username>@<ip>` works, `sudo whoami` returns `root`. Do NOT proceed until verified.

### Phase 2 -- SSH hardening

```bash
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl reload sshd
```

**Verify:** `ssh root@<ip>` is rejected. Admin key login still works.

### Phase 3 -- Deploy user

```bash
sudo adduser --system --group --shell /bin/bash --home /home/deploy deploy
sudo mkdir -p /home/deploy/.ssh
sudo chown deploy:deploy /home/deploy/.ssh
sudo chmod 700 /home/deploy/.ssh
# The operator's key, usable only from the WireGuard subnet; no
# forwarding, a pty for an interactive shell:
echo 'restrict,pty,from="10.213.17.0/24" <operator public key>' |
  sudo -u deploy tee /home/deploy/.ssh/authorized_keys >/dev/null
sudo chmod 600 /home/deploy/.ssh/authorized_keys
```

A host provisioned with `deploy` on `/usr/sbin/nologin`: `sudo usermod -s /bin/bash deploy`, then the `authorized_keys` lines above.

**Verify:** `sudo -u deploy whoami` -> `deploy`. `sudo -u deploy sudo whoami` -> denied. Once WireGuard is up (Phase 6), from the workstation: `ssh deploy@10.213.17.1 true` succeeds; the same over the public IP is refused.

### Phase 4 -- Docker

The five Docker packages are pinned in [`docker/host-versions.txt`](../../docker/host-versions.txt) ([ADR-0009](../adr/0009-pin-docker-versions-across-environments.md)) and installed by `scripts/ops/docker-converge.sh`. Docker must exist before Phase 6 (the WireGuard drop-in orders `docker.service` after `wg0`), but the deploy clone comes in Phase 8, so step 2 runs the script from a throwaway public clone.

1. Add Docker apt repository:

   ```bash
   sudo apt-get install -y ca-certificates curl
   sudo install -m 0755 -d /etc/apt/keyrings
   sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
   sudo chmod a+r /etc/apt/keyrings/docker.asc
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
     https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}") stable" | \
     sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
   sudo apt-get update
   ```

2. Install and hold the pinned packages; give `deploy` the daemon and the system journal, where the containers log:

   ```bash
   git clone --depth 1 https://github.com/Projekt-Manager-Org/Projekt-Manager.git /tmp/pm
   sudo /tmp/pm/scripts/ops/docker-converge.sh
   rm -rf /tmp/pm
   sudo usermod -aG docker,systemd-journal deploy
   ```

3. Raise UDP socket buffers for HTTP/3:

   Caddy's HTTP/3 listener (quic-go) wants ~7 MiB of UDP receive/send buffer; Ubuntu's default `net.core.rmem_max` is ~208 KiB. UDP buffer limits are a host kernel knob shared across all network namespaces, so this has to happen on the host even though Caddy runs in a container. Without it Caddy boots fine but logs `failed to sufficiently increase receive buffer size` on every start and HTTP/3 throughput is capped well below line rate. See [quic-go UDP-Buffer-Sizes](https://github.com/quic-go/quic-go/wiki/UDP-Buffer-Sizes).

   ```bash
   sudo tee /etc/sysctl.d/99-projekt-manager-quic.conf >/dev/null <<'EOF'
   # HTTP/3 UDP buffers for Caddy (quic-go).
   # See https://github.com/quic-go/quic-go/wiki/UDP-Buffer-Sizes
   net.core.rmem_max = 7500000
   net.core.wmem_max = 7500000
   EOF
   sudo sysctl --system
   ```

4. Keep container lines out of `/var/log/syslog`, where Ubuntu copies every journal line:

   ```bash
   sudo tee /etc/rsyslog.d/10-projekt-manager.conf >/dev/null <<'EOF'
   # The containers of docker-compose.yml log to the systemd journal only.
   :programname, ereregex, "^projekt-manager-(app|db|backup|caddy)-" stop
   EOF
   sudo rsyslogd -N1 && sudo systemctl restart rsyslog
   ```

   The journal limits its own size: 10 % of the filesystem, at most 4 GB (`SystemMaxUse=` in `man journald.conf`). To clean up by hand: `sudo journalctl --vacuum-time=<age>`, e.g. `14d`. It applies to the whole host journal, [CI check overrides](manual-deploy.md#ci-check) included, and deletes archived files whose oldest line is older than that, newer lines in them too; add `--rotate` to include the active files, today's lines with them.

**Verify:**

```bash
apt-mark showhold             # all five listed
sudo -u deploy docker ps      # empty table, not "permission denied"
sysctl net.core.rmem_max      # 7500000
sudo -u deploy journalctl -n 1   # a system line, no permission hint
for tag in projekt-manager-app-1 other; do logger -t "$tag" syslog-check; done
sleep 1; sudo grep syslog-check /var/log/syslog   # only the line from "other"
```

`deploy.sh` re-checks the pins on every deploy.

#### Upgrading pinned versions

A Docker release arrives once a quarter as a grouped Renovate PR (`docker-host`, branch `renovate/docker-host`) that edits only `docker/host-versions.txt`. CI does not run the pins: the VPS (staging) switches to them **before** the merge. Merging finalizes the bump; closing it skips the round (step 5). Outside the schedule window Renovate leaves the PR as it is. While open, the PR blocks Renovate's other scheduled PRs, so act on it within days.

```
Renovate PR ─▶ 1. review ─▶ 2. switch the VPS ─▶ 3. acceptance ─┬─ pass ─▶ 4. merge, converge the dev workstation, real deployment
                                                                 └─ fail ─▶ 5. revert, close the PR
```

Out of schedule (a security advisory, [§ Triaging a Docker host advisory](#triaging-a-docker-host-advisory)): tick `docker-host` under "Awaiting Schedule" on the Dependency Dashboard, or edit the pins file in a PR yourself. Same procedure.

**1. Review** the [release notes](https://docs.docker.com/engine/release-notes/) of every package the PR moves:

- Networking, iptables/nftables and firewall entries first: published ports, ufw and WireGuard are where Engine releases change behaviour.
- Compose: changes to when `compose up` recreates containers.
- A fresh `.0` release: let it settle (skip it) unless a fix is needed now.
- **`containerd.io` minor change** (e.g. 2.3 → 2.4): a one-way door. Upstream supports sequential minor upgrades only, never downgrades, and may migrate storage formats. Never skip a minor: if the PR jumps two, edit `containerd.io` on the PR branch to the last patch of the next minor first. A revert takes step 5c, not 5b.

**2. Switch the VPS** once the PR's CI is green (it publishes the images). It stays on the new versions unless you revert. The first time in a round, deploy current `main` before it and rebase the PR if it is behind (its checkbox; by hand if you edited the pins, the checkbox discards edits): then the switch, and a revert, change only Docker. Not when you repeat this step: the host is no longer on the pins of `main`.

```bash
sudo /opt/projekt-manager/scripts/ops/docker-bump.sh switch origin/renovate/docker-host
```

It records the Postgres `system_identifier` (once, in `/var/lib/projekt-manager/docker-bump-sysid`: it names the cluster, so a later switch refuses on another one; after replacing the cluster on purpose, a restore or a reseed on a new volume, delete the file), runs one backup cycle as the restore point, records the deployed commit for a revert (`docker-bump-previous`, same folder), then moves the host: `deploy.sh <ref>` checks out the PR's pins and refuses at the drift guard, `docker-converge.sh` installs them, `deploy.sh <sha>` deploys the SHA the first run checked out, even if Renovate rebased the branch meanwhile. It asks for the passphrase of `secrets.env.age`, the binary keyring and the backup key: have them ready, the app is down until the keyring is in.

The backups run while the app is up, so the outage does not grow with the database. Measured on staging, 2027-01-01 (528 MB database):

|                             | Backups, app up | Outage                                      |
| --------------------------- | --------------- | ------------------------------------------- |
| `switch`                    | 2 × 3 min       | under 2 min                                 |
| `revert --fresh-state` (5c) | 1 × 3 min       | 5½ min: image downloads and the Caddy build |

Keep clear of the [scheduled backups](backup/overview.md#cadence): a second one at the same time competes for memory.

A converge that moves `docker-ce` or `containerd.io` restarts the Docker daemon (no `live-restore`): every container stops, `restart: unless-stopped` brings them back, and the binary/backup-key tmpfs is wiped. The app stays down until the second `deploy.sh` reloads the keys ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).

**3. Acceptance.** All four pass = the bump works. The script runs 1, 2 and 4 and ends with `PASS` (and records the tested SHA for step 4), or `FAIL` and the next step:

1. The second `deploy.sh` exits 0 and the backup key is loaded: containers up, both keys loaded, `/api/health` inside the app (DB query + external object storage, i.e. container DNS and egress), and `https://$DOMAIN/api/health` through Caddy on the published WireGuard address.
2. One backup cycle exits 0. Nothing else checks the backup container after a converge.
3. **By hand**, from the workstation over WireGuard: `curl -fsS https://$DOMAIN/api/health` returns `"status":"ok"`. The host-side probe never traverses the forwarding rules a client's packets take.
4. The `system_identifier` equals the recorded one: the data is the same Postgres cluster. A lost volume would come back empty, and the app would still report healthy.

Not covered, accepted: ACME renewal (DNS-01 egress from Caddy, weeks later; Caddy retries), load-dependent limits, the next reboot.

**4. Pass.** Merge the PR once `sudo /opt/projekt-manager/scripts/ops/docker-bump.sh merge-check origin/renovate/docker-host` says `unchanged`. It compares the PR's pins with those of the SHA the last accepted switch recorded: the PR rebases whenever `main` moves inside the window, which does not matter, but a newer Docker release does (repeat from step 2). Dev workstation: `git pull`, `sudo scripts/ops/docker-converge.sh`, `docker compose up -d` ([local-dev.md](local-dev.md)). Deploying the merged `main` to the VPS needs no converge.

**Real deployment**, after the merge, in two moves, so that a revert changes only Docker and never puts an older app on a newer database:

1. `deploy.sh <sha>` with the last commit on `main` before the bump.
2. `docker-bump.sh switch <sha>` with the merge commit of the bump, once its CI run on `main` is green: the script overrides `deploy.sh`'s CI check.

Do it within a day of the merge: GHCR keeps only recent images, and revert c needs those of step 1 ([ADR-0011 § Retention](../adr/0011-build-images-in-ci-distribute-via-ghcr.md)).

**Later**, those images may be gone: `switch` straight to the current `main` commit (full SHA, CI green). Should it fail:

1. Open a PR that puts the old pins back on `main`. Its CI publishes the images, about 7 minutes.
2. `docker-bump.sh revert --fresh-state origin/<its branch>`. Always name the branch: without it, the revert returns to the older app too. Merge the PR after the acceptance; until then, `deploy.sh` refuses `main`. The VPS and the dev workstation then have to go back too: the same command on the VPS, `sudo scripts/ops/docker-fresh-state.sh` on the workstation, not the converge that `deploy.sh` suggests.

**5. Fail.** Finish with this script, a new `switch` or a `revert`, not with `deploy.sh`: the recorded commit would go stale. Revert, then close the PR after the schedule window (the first seven days of January, April, July and October). A grouped PR has no version in its title, so Renovate recreates one closed inside the window. Reverts, in order of preference, each followed by the same acceptance against the recorded `system_identifier`. b and c return to the commit deployed before the switch, its app version included. If something else was deployed since, they refuse: name a commit with the old pins (`revert [--fresh-state] <ref>`), e.g. the PR branch of step 4, _Later_.

- **a. Roll forward.** Docker fixes most regressions in the next patch. If one is out, edit the pins on the PR branch to it and repeat from step 2.
- **b. Downgrade with apt** to the old pins. Low risk when `containerd.io` stays within one minor; unsupported upstream across one (use c). Needs no healthy stack:

  ```bash
  sudo /opt/projekt-manager/scripts/ops/docker-bump.sh revert
  ```

- **c. Fresh Docker state, volumes kept** (after a containerd minor change, or when b leaves the daemon broken or without its images). In place of the converge, `scripts/ops/docker-fresh-state.sh` moves the state aside, installs the old pins before any daemon starts, then starts Docker and checks it. Named volumes (Postgres data) stay in place; `deploy.sh` pulls and builds the rest, so the script first checks that the registry still has the images:

  ```bash
  sudo /opt/projekt-manager/scripts/ops/docker-bump.sh revert --fresh-state   # asks before it stops Docker
  ```

  After `PASS`, delete the old state with the `rm -rf` line the script ends with.

- **d. Restore from backup:** [backup/recovery.md](backup/recovery.md).

Side effects of any converge or revert:

- Each `docker-ce` or `containerd.io` change restarts the daemon: an outage until the key paste.
- Firewall rules a newer Engine created can outlive a downgrade. A reboot clears Docker's chains (ufw restores its own), at the cost of one more key paste.
- BuildKit cache errors while building Caddy: as `deploy`, `docker builder prune -af`, then re-run `deploy.sh`.

`scripts/ops/docker-converge.sh --check` reports drift without installing (no root needed).

**Note:** Docker group membership = effective root. See ADR-0012 residual risks.

**Dev workstation:** same versions, different account -- see [local-dev.md § Installing Docker](local-dev.md#installing-docker).

#### Triaging a Docker host advisory

`docker-host-advisories.yml` opens one issue, assigned to the operator, per upstream advisory for a pinned package that is not MEDIUM/LOW. Source repos per package: [`docker/host-advisory-repos.txt`](../../docker/host-advisory-repos.txt). It does not check versions: you do.

```
issue ─▶ applies? ─┬─ no  ─▶ close, reason in the closing comment
                   └─ yes ─▶ fix in Docker's apt repo? ─┬─ no  ─▶ leave open (weekly wrangler re-checks)
                                                         └─ yes ─▶ out-of-schedule bump (above); label the PR deploy-asap before merging
```

**Not applicable** when the advisory needs any of these. Check the host facts on the host, at every triage — they can drift:

| Needs                                                                                                            | Our hosts                                                                                                                                                                                                                                                                                 | Check                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| containerd's CRI API (kubelet, `crictl`)                                                                         | not served: the `cri` gRPC service is disabled; the `io.containerd.cri.v1` images/runtime plugins still load, so a flaw in them that needs no CRI API applies                                                                                                                             | `sudo ctr plugins ls \| grep -i cri` → no `io.containerd.grpc.v1` row                                                                |
| the daemon API over TCP                                                                                          | unix socket only                                                                                                                                                                                                                                                                          | `systemctl show docker.socket -p Listen` → only `/run/docker.sock (Stream)`; `sudo ss -ltnp \| grep dockerd` → nothing               |
| a malicious client of the daemon or BuildKit API                                                                 | only the docker group reaches the socket, and membership is root-equivalent ([ADR-0012](../adr/0012-manual-pull-based-deploy-over-wireguard.md))                                                                                                                                          | `getent group docker` → VPS: `deploy` only; dev: the developer's own login                                                           |
| Swarm / encrypted overlay, rootless mode, an authz plugin                                                        | none                                                                                                                                                                                                                                                                                      | `docker info --format '{{.Swarm.LocalNodeState}} {{.SecurityOptions}} {{.Plugins.Authorization}}'` → `inactive`, no `rootless`, `[]` |
| checkpointing a container, or restoring one from a checkpoint (`docker checkpoint`, `ctr`, `runc`)               | never done: Docker refuses it unless the daemon is experimental, which ours is not; we never run `ctr` (root only) or `runc` for it. A missing `criu` is no proof: `ctr containers restore` starts the runtime named in the checkpoint without needing `criu`                             | `docker info --format '{{.ExperimentalBuild}}'` → `false`; `stat -c '%U:%G %a' /run/containerd/containerd.sock` → `root:root 660`    |
| an untrusted build definition or build context (Dockerfile, compose or bake file; the local files a build sends) | built only to be run: whoever writes either already runs code as root on every host that builds it (`deploy.sh <ref>` re-execs that ref's script in the docker group; dev runs its compose); a flaw triggered by what the build pulls (base image, `# syntax` frontend, registry) applies | —                                                                                                                                    |
| Windows                                                                                                          | Ubuntu                                                                                                                                                                                                                                                                                    | —                                                                                                                                    |
| a version we do not run                                                                                          | `docker/host-versions.txt`                                                                                                                                                                                                                                                                | `docker version` (Engine, containerd, runc); `docker buildx inspect \| grep BuildKit`                                                |

Otherwise it applies. The fix may reach Docker's apt repo late, or only in a new minor; a `containerd.io` minor bump follows step 1's never-skip-a-minor rule. The `deploy-asap` label makes the merge open a _Deploy pending_ issue. On the real deployment, `deploy.sh` then refuses until the host is converged: a daemon restart and a key paste ([manual-deploy.md § Failure modes](manual-deploy.md#failure-modes), `Docker host does not match the pins`).

Upstream edits an advisory after its closed issue was last updated → the issue reopens with a comment: triage again. A red run: [dep-management.md](dep-management.md#cve-handling).

### Phase 5 -- Host firewall & brute-force protection

Host-level firewall (ufw) mirrors the cloud firewall policy. If the cloud provider has no firewall, or the server moves to a different provider, ufw is the baseline.

```bash
sudo apt-get install -y ufw fail2ban

# Default deny inbound, allow outbound
sudo ufw default deny incoming
sudo ufw default allow outgoing

# Allow SSH and WireGuard only
sudo ufw allow 22/tcp
sudo ufw allow 51820/udp

sudo ufw enable
```

**Verify:** `sudo ufw status verbose` -- 22/tcp and 51820/udp ALLOW, default deny incoming.

```bash
sudo tee /etc/fail2ban/jail.local << 'EOF'
[sshd]
enabled = true
port = ssh
filter = sshd
maxretry = 5
bantime = 3600
findtime = 600
EOF
sudo systemctl enable fail2ban
sudo systemctl start fail2ban
```

Confirm unattended-upgrades:

```bash
sudo apt-get install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades   # select Yes
```

**Verify:** `sudo fail2ban-client status sshd` -- jail active, 0 banned.

### Phase 6 -- WireGuard

See [wireguard-setup.md](wireguard-setup.md).

### Phase 7 -- Git access for deploy user

Read-only Deploy Key scoped to this repo (outbound only).

1. Generate keypair:

   ```bash
   sudo -u deploy ssh-keygen -t ed25519 -C "deploy-git@projekt-manager" \
     -f /home/deploy/.ssh/github_deploy -N ""
   ```

2. Configure SSH:

   ```bash
   sudo tee /home/deploy/.ssh/config << 'EOF'
   Host github.com
     IdentityFile ~/.ssh/github_deploy
     IdentitiesOnly yes
   EOF
   sudo chown deploy:deploy /home/deploy/.ssh/config
   sudo chmod 600 /home/deploy/.ssh/config
   ```

3. Add public key as **read-only** Deploy Key on GitHub (Repo > Settings > Deploy keys, write access unchecked):
   ```bash
   sudo cat /home/deploy/.ssh/github_deploy.pub
   ```

**Verify:** `sudo -u deploy ssh -T git@github.com` -- "successfully authenticated" (exit code 1 is normal).

### Phase 8 -- Application

1. Clone:

   ```bash
   sudo mkdir -p /opt/projekt-manager
   sudo chown deploy:deploy /opt/projekt-manager
   ```

   From here on, on the VPS as `deploy` (`ssh hetzner` — your ssh-config alias, see [Operator scripts](index.md#operator-scripts)):

   ```bash
   git clone <repo-ssh-url> /opt/projekt-manager
   ```

2. Replacing a server? Put the copies of `.env` and `secrets.env.age` in place ([manual-deploy.md § Keep a copy](manual-deploy.md#keep-a-copy)) and go on with step 3. Otherwise create `.env` from the production template:

   ```bash
   cp /opt/projekt-manager/.env.production.example /opt/projekt-manager/.env
   ```

   Fill in `DOMAIN`, plus the object-storage values per [object-storage-provisioning.md § Wire the deploy](object-storage-provisioning.md): `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`. Defaults for `WG_BIND_IP` and `SEED` are pre-set.

   Secrets (`POSTGRES_PASSWORD`, `STORAGE_SECRET_KEY`, `CLOUDFLARE_API_TOKEN`) go in `secrets.env.age` only -- see Phase 9.
   `DATABASE_URL` is built by `docker-compose.yml` from `POSTGRES_PASSWORD` -- do not set it in `.env`.

3. Complete Phase 9, then deploy:
   ```bash
   /opt/projekt-manager/scripts/deploy.sh origin/main
   ```

**Verify:** Use `docker` directly, not `docker compose`: compose re-parses `docker-compose.yml`, needs every secret in shell env and aborts with `CLOUDFLARE_API_TOKEN must be declared`.

```bash
docker ps --filter name=projekt-manager-
docker exec projekt-manager-app-1 \
  node -e "fetch('http://'+require('os').hostname()+':3000/api/health').then(r=>process.exit(r.ok?0:1))"
```

Note: `curl https://localhost/api/health` does NOT work from the server -- Caddy binds to `${WG_BIND_IP}:443` only. Use the `docker exec` path above or test from a WireGuard client.

### Phase 8.1 -- First-login ritual (one-time)

Creates the first admin account on a fresh `pgdata` volume. The app's startup hook reads `BOOTSTRAP_ADMIN_*` vars, inserts one `owner`-role user, and is a no-op on subsequent starts (ADR-0010).

1. Confirm stack is running (Phase 8 verify).

2. Verify empty users table:

   ```bash
   docker exec projekt-manager-db-1 \
     psql -U pm -d projekt_manager -c 'SELECT count(*) FROM users;'
   # expect: 0
   ```

3. Set bootstrap vars in `.env`:

   ```bash
   openssl rand -base64 24   # generate password
   nano /opt/projekt-manager/.env
   ```

   Set `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_DISPLAY_NAME` (optional).
   Password policy: >=8 chars, <=72 UTF-8 bytes, not in common-password blocklist.

4. Re-run deploy to pick up the new `.env`. `compose up -d` (invoked by `deploy.sh`) detects the interpolated-config change for `app` and recreates it; `deploy.sh` sources `secrets.env.age` itself:

   ```bash
   /opt/projekt-manager/scripts/deploy.sh   # same ref used in Phase 8 step 3
   ```

5. Confirm bootstrap:

   ```bash
   docker logs projekt-manager-app-1 --tail=30 | grep -F 'Bootstrap admin user'
   ```

6. From WireGuard client: log in at `https://${DOMAIN}`, then rotate password immediately:

   ```bash
   NEW_PW="$(openssl rand -base64 24)"
   echo "$NEW_PW"   # save to password manager NOW

   curl -sS -c /tmp/pm-cookies.txt \
     -H 'Content-Type: application/json' \
     -d '{"username":"<USERNAME>","password":"<BOOTSTRAP_PW>"}' \
     "https://${DOMAIN}/api/auth/login"

   curl -sS -b /tmp/pm-cookies.txt \
     -H 'Content-Type: application/json' \
     -d "{\"currentPassword\":\"<BOOTSTRAP_PW>\",\"newPassword\":\"${NEW_PW}\"}" \
     "https://${DOMAIN}/api/auth/change-password"

   shred -u /tmp/pm-cookies.txt
   ```

7. Scrub bootstrap vars from `.env` (delete or comment out all three `BOOTSTRAP_ADMIN_*` lines).

8. Re-run deploy to pick up the scrubbed `.env`, then confirm no bootstrap warning:

   ```bash
   /opt/projekt-manager/scripts/deploy.sh   # same ref used in Phase 8 step 3
   docker logs projekt-manager-app-1 --tail=30 | grep -F 'Bootstrap admin user' || echo 'ok -- no bootstrap'
   ```

9. Log in from WireGuard client with new password to confirm.

### Phase 8.2 -- Reset pgdata (test VPS only)

Wipes the Postgres volume, then re-runs the first-login ritual on a clean DB. **Do not run on a VPS that holds real data** — this deletes all users, customers, projects, sessions and `attachment` rows. The test-VPS use case: a schema change or migration collapse has diverged from the deployed DB's ledger (see troubleshooting's `source <(age -d …)` entry and the 2026-04-18 session), and recreating is cheaper than reconciling. To land dev's data instead of an empty DB, follow [recover-from-schema-change.md](recover-from-schema-change.md).

The B2 bucket is not wiped: the app key cannot destroy versions (ADR-0022). The old objects stay, unreferenced. Until the first upload or the next [sync-dev-to-vps.md](sync-dev-to-vps.md), the app's daily orphan sweep logs a bucket/database mismatch refusal: expected here, see [object-storage-provisioning.md § Orphan reconciliation](object-storage-provisioning.md#orphan-reconciliation). After that, the sweep or the sync hides the old keys and the bucket lifecycle reaps them once any retention ends.

Unlike Phase 8.1 (which writes `BOOTSTRAP_ADMIN_*` to `.env` and relies on a later scrub step), 8.2 injects them as shell env. The plaintext admin password never lands in `.env`, removing the risk of a forgotten scrub leaving it in the repo.

1. Stop and remove the app and db containers. Use `docker` directly rather than `docker compose down` — the latter requires all secret vars to interpolate, which aren't sourced at this point:

   ```bash
   docker stop projekt-manager-app-1 projekt-manager-db-1
   docker rm   projekt-manager-app-1 projekt-manager-db-1
   ```

2. Remove the data volume, and the export archives it knew of:

   ```bash
   docker volume rm projekt-manager_pgdata projekt-manager_takeout-staging
   ```

3. Bring the stack back up with inline bootstrap env. The `eval "$(age -d …)"` form avoids the process-substitution deadlock (troubleshooting.md):

   ```bash
   cd /opt/projekt-manager
   set -a
   eval "$(age -d secrets.env.age)"   # prompts for passphrase once
   set +a
   export BOOTSTRAP_ADMIN_USERNAME="admin"
   BOOTSTRAP_ADMIN_PASSWORD="$(openssl rand -base64 24)"
   echo "$BOOTSTRAP_ADMIN_PASSWORD"   # save to password manager NOW
   export BOOTSTRAP_ADMIN_PASSWORD
   export BOOTSTRAP_ADMIN_DISPLAY_NAME="Admin"
   export APP_IMAGE_TAG="sha-$(git rev-parse HEAD)"
   docker compose up -d
   ```

   The backup service is profile-gated (`profiles: [backup]` in docker-compose.yml). Without `--profile backup`, compose does not include it in this `up -d`'s managed set, so its current state is left unchanged — `Up` stays `Up`, `Exited` stays `Exited`. Pass `--profile backup` to reconcile it alongside app+db against the target SHA; stop it explicitly with `docker stop projekt-manager-backup-1` before step 1 if you want it quiesced during the reset.

4. Confirm bootstrap ran:

   ```bash
   docker logs projekt-manager-app-1 --tail=30 | grep -F 'Bootstrap admin user'
   ```

5. Log in from a WireGuard client as `admin` with the generated password, then rotate via the UI (user menu → change password) or the `/api/auth/change-password` flow in Phase 8.1 step 6.

6. Clear the bootstrap vars and recreate the app container so they are no longer injected:

   ```bash
   unset BOOTSTRAP_ADMIN_USERNAME BOOTSTRAP_ADMIN_PASSWORD BOOTSTRAP_ADMIN_DISPLAY_NAME
   # APP_IMAGE_TAG + secrets are still in the shell from step 3.
   docker compose up -d --force-recreate app
   docker inspect projekt-manager-app-1 --format '{{range .Config.Env}}{{println .}}{{end}}' | grep BOOTSTRAP
   # expect: BOOTSTRAP_ADMIN_USERNAME=, BOOTSTRAP_ADMIN_PASSWORD=, BOOTSTRAP_ADMIN_DISPLAY_NAME= (all empty)
   ```

   `--force-recreate app` is required: `BOOTSTRAP_ADMIN_*` flow through as compose-interpolated runtime env, not as part of the config hash compose compares, so a plain `up -d` would consider the existing container up-to-date and do nothing, leaving the password baked into the old container's docker metadata.

   Alternative: run `scripts/deploy.sh <ref>` — it sources `secrets.env.age` without bootstrap vars and recreates the app as part of the normal deploy flow.

### Phase 9 -- Deploy bootstrap

Sets up `scripts/deploy.sh` with encrypted secrets and performs the first deploy. See [manual-deploy.md § Bootstrap](manual-deploy.md#bootstrap-first-run-on-fresh-vps) for the authoritative procedure.

**Verify from WireGuard client:**

```bash
curl -v --resolve "${DOMAIN}:443:10.213.17.1" "https://${DOMAIN}/api/health"
# 200 OK with real Let's Encrypt cert (for initial cert, see caddy-tls-bootstrap.md)
```

**Verify from outside VPN:**

```bash
curl --connect-timeout 5 "https://<server-public-ip>/api/health"
# expect: timeout (443 not bound on public interface)
```

### Phase 10 -- Outside alarm

Nobody notices a server that is down, or backups that stop, until someone needs them. [outside-alarm.md](outside-alarm.md) sets up the alarm and proves it with a test.
