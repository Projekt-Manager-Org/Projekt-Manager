# Ops Docs

Who does what in operations — the operating company's duties, the operator role, the system's limits: [Betriebsverantwortung](../compliance/betriebsverantwortung.md).

## Setup (one-time)

| Document                                                         | Purpose                                                            |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| [server-setup.md](server-setup.md)                               | VPS provisioning: OS, SSH, deploy user, Docker, fail2ban           |
| [wireguard-setup.md](wireguard-setup.md)                         | WireGuard VPN server and peer onboarding                           |
| [dns-setup.md](dns-setup.md)                                     | Domain DNS configuration (A record → WireGuard IP)                 |
| [caddy-tls-bootstrap.md](caddy-tls-bootstrap.md)                 | First-time TLS certificate provisioning via LE staging             |
| [object-storage-provisioning.md](object-storage-provisioning.md) | Backblaze B2 bucket + app key + CORS for attachments               |
| [outside-alarm.md](outside-alarm.md)                             | Alarm when the server or its backups stop: setup, test, what to do |

## Operations (repeatable)

| Document                                                       | Purpose                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [manual-deploy.md](manual-deploy.md)                           | Deploy, rollback, secrets management                                                                   |
| [sync-dev-to-vps.md](sync-dev-to-vps.md)                       | Destructive sync of dev DB + object storage to the VPS                                                 |
| [sync-vps-to-dev.md](sync-vps-to-dev.md)                       | Destructive sync in reverse — VPS state back into dev                                                  |
| [recover-from-schema-change.md](recover-from-schema-change.md) | Wipe + reseed + sync after a `0000_baseline.sql` edit                                                  |
| [remove-protected-data.md](remove-protected-data.md)           | Remove invoices or audit entries that the database protects                                            |
| [backup/](backup/overview.md)                                  | Layer 2 backup — setup, DR restore, drills, troubleshooting                                            |
| [binary-key/](binary-key/overview.md)                          | Layer 3 binary `age` identity — setup, paste-after-reboot, drills, recovery, rotation, troubleshooting |
| [troubleshooting.md](troubleshooting.md)                       | Known traps, and how to find an error in the logs                                                      |
| [local-dev.md](local-dev.md)                                   | Local development environment                                                                          |
| [dep-management.md](dep-management.md)                         | Coverage matrix, guards, CVE handling, quarterly lifecycle review                                      |

## Operations record

Drills, restores and rotations are recorded outside the systems they exercise — a file on the workstation dies with the workstation. Use the procedure's recurring calendar event (monthly drills) or a one-off event (restore, rotation), and name custody copies by label (copy A / copy B), never by location.

## Key custody

Applies to both operator-held `age` identities — binary ([binary-key/](binary-key/overview.md)) and backup ([backup/](backup/overview.md)). Custody copies = the working copy plus any off-system copies.

| Copy              | Where                                                                                                 | Role                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working copy      | One password-manager entry per identity: the full file text, in a multi-line field                    | Every routine paste and command reads from here. Not an off-system copy.                                                                                                                                   |
| Off-system copies | Offline: encrypted USB, paper written by hand (a print spooler writes it to disk), air-gapped KeePass | Survive loss of the password manager. Labelled copy A, copy B, …                                                                                                                                           |
| Retired           | Entry and copies marked "retired, read-only"                                                          | Decrypt what the old keypair protected; kept until the last of it is deleted, then destroyed with every custody copy. Binary: none — retired keys stay in the keyring ([rotation](binary-key/rotation.md)) |

A password field holds one line — keep the text in the entry's notes field. If the password manager has none, one field per key works too: paste them in turn, each followed by Enter, before Ctrl-D.

The system's line: the identity is operator-held — never on the VPS disk, in CI, git, chat or a plain cloud drive, and no identity file persists on the workstation. The rest is the operating company's call, recommended but not enforced: how the password manager keeps and backs up its vault, how many off-system copies and where ([Betriebsverantwortung §4](../compliance/betriebsverantwortung.md#4-empfehlungen-an-den-betreiber)). Without an off-system copy, losing the password-manager entry is losing the identity. Keep the label → location map outside the password manager too — it is needed exactly when the password manager is gone.

Plaintext secrets — identities, decrypted `secrets.env` — are handled on the operator workstation; only encrypted secret files travel (over SSH). The live VPS is inside the trusted domain: compromise there loses everything anyway ([ADR-0024 § Trust model](../adr/0024-client-side-encryption-of-binary-attachments.md#trust-model)). On the workstation, tmpfs can still be swapped to disk — encrypted swap or disk is the operating company's call.

### Working file

For a command that reads a secret from a file — an identity or a decrypted `secrets.env`. tmpfs only (`$XDG_RUNTIME_DIR` is `/run/user/<uid>` on systemd); `rm -rf "$W"` is the teardown, no `shred` needed. An identity never goes through an editor — swap and backup files outlive the teardown; editing `secrets.env` needs an editor without swap, viminfo or personal vimrc (`vim --clean -n`). Echo stays off while a key is pasted:

```bash
W="$XDG_RUNTIME_DIR/age-work"
install -d -m 700 "$W"
stty -echo; (umask 077; cat > "$W/identity.txt"); stty echo   # paste the entry, Enter, Ctrl-D
# … run the command with "$W/identity.txt" …
rm -rf "$W"
```

Interrupted mid-paste? `stty echo; rm -rf "$W"`.

A recipient check needs no file: `stty -echo; age-keygen -y; stty echo`, paste, Enter, Ctrl-D prints the `age1...` recipient.

### New identity

Both keys: `-pq`.

```bash
W="$XDG_RUNTIME_DIR/age-work"
install -d -m 700 "$W"
age-keygen -pq -o "$W/identity.txt"   # prints the recipient
cat "$W/identity.txt"                 # copy into a new password-manager entry
```

Pause clipboard history before the copy — a history tool keeps the key on disk. After the copy: clear the clipboard; in tmux, also `tmux clear-history`.

Mint the off-system copies the operating company keeps, then `rm -rf "$W"`.

### Operator scripts

Restores, drills, rotations and `secrets.env.age` edits run from `scripts/ops/` in a repo checkout on the workstation. They need:

| What                                                                                                                                                                                | For                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `age`, `age-keygen` per [Runtime Requirements](../../CONTRIBUTING.md#runtime-requirements)                                                                                          | every script                                                                    |
| `$XDG_RUNTIME_DIR` on tmpfs                                                                                                                                                         | the [working file](#working-file) directory; refused otherwise, removed on exit |
| `ssh "$SSH_TARGET"` (default `hetzner`) reaches the VPS as `deploy` over WireGuard ([Accounts](server-setup.md#accounts)) — check: `ssh -o BatchMode=yes hetzner whoami` → `deploy` | deployed values, the backup container, `secrets.env.age`                        |
| Docker                                                                                                                                                                              | backup drill and restore: the check runs in the backup image                    |
| Node per `.nvmrc`, `npm ci` done, `jq`, `file`                                                                                                                                      | binary-key drill, restore                                                       |
| `vim`                                                                                                                                                                               | editing a secret                                                                |

Each asks for what it needs pasted; none prints a private key or a secret value.
