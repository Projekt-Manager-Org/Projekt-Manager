# Binary Attachment Key — Overview

Operator navigation page for the binary-attachment encryption identity ([ADR-0024](../../adr/0024-client-side-encryption-of-binary-attachments.md)). Design rationale and alternatives live in the ADR; this runbook is procedures only. The big-picture map across all three data layers lives in the root [DATA.md](../../../DATA.md).

## What the binary identity is

A long-lived post-quantum `age` key pair (`age1pq1…`) whose public recipient (`BINARY_AGE_RECIPIENT`) is embedded in the `app` container env, and whose private identity is operator-held ([Key custody](../index.md#key-custody)). Every binary uploaded through the app is encrypted in the browser with a fresh per-blob AES-256-GCM data-encryption key (DEK); the server wraps that DEK with the public recipient and stores the wrapped envelope (`wrappedDek`) on the `attachment` row **and** at the start of the object body — so the keyring alone decrypts any object, even one whose row is lost ([drills.md](drills.md) exercises that path monthly). Objects written before #1240 carry an X25519 envelope in object metadata instead; retired keys open them. B2 sees only ciphertext — the bytes plus a per-blob nonce, opaque to the provider — and the wrapped envelopes, useless without the identity.

After a [rotation](rotation.md) the loaded file is a **keyring**: the active identity (new wraps) plus every retired one (`BINARY_AGE_RETIRED_RECIPIENTS`, unwrap only).

```
┌──────────────────────┐ presigned PUT (header‖ciphertext) ┌──────────────────────────┐
│  browser             │ ────────────────────────────────▶ │  Backblaze B2 bucket     │
│  AES-256-GCM encrypt │                                   │  /<projectId>/<attId>... │
│  (per-blob DEK)      │                                   │                          │
└──────────────────────┘                                   └──────────────────────────┘
           │
           │ init: { dekMaterial, sizeBytes, ... } → envelope header; sign → PUT URL
           ▼
┌──────────────────────┐   age-wrap with recipient   ┌──────────────────────────────┐
│  app server          │ ──────────────────────────▶ │  attachments.wrappedDek      │
│  KeyEnvelopeService  │                             │  (schema-level audit-excl.)  │
│  reads identity from │                             └──────────────────────────────┘
│  /run/binary-key/    │
│  identity (tmpfs)    │
└──────────────────────┘
           ▲
           │ paste after every reboot
           │
┌──────────────────────┐
│  operator custody    │  password-manager entry + recommended off-system copies
└──────────────────────┘
```

The Service Worker decrypt path (synthetic origin `/encrypted-storage/<projectId>/<attachmentId>.<variant>`) fetches DEK material from the app, decrypts ciphertext from B2, and serves plaintext bytes to `<img>`, `<iframe>` PDF preview, and `<a href download>` consumers. Bulk download uses per-file `bulk-fetch` + browser-side streaming-zip — no server-side zip artifact.

## What it protects

B2 ciphertext. Provider operations, support staff with bucket access, leaked data-plane S3 tokens, and subpoenas served to Backblaze all see only opaque bytes ([ADR-0024 § Trust model](../../adr/0024-client-side-encryption-of-binary-attachments.md#trust-model)). A live VPS with the identity loaded is **out of scope** — code execution on the running app reads DEKs as the app does. A lost VPS disk does not expose attachments: the identity is tmpfs-only. It does expose the database and credentials.

## Relation to the backup key

The binary identity and the backup identity are **independent keypairs** (separate env vars `BINARY_AGE_RECIPIENT` / `BACKUP_AGE_RECIPIENT`, separate tmpfs files, independent rotation cadence, independent blast radius). After every VPS reboot, the operator pastes **both** identities — order does not matter, but the failure modes diverge:

- Missed binary paste = **app refuses to start** ([ADR-0024 §Decision "Boot probe"](../../adr/0024-client-side-encryption-of-binary-attachments.md#decision)). Hard down. Operator notices because the app is unreachable.
- Missed backup paste = Tier 2 drills stale, freshness badge amber ([ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)). App keeps serving.

Two pastes after every reboot is the canonical post-restart workflow. See [load.md § Two-paste workflow](load.md#two-paste-workflow).

## When to use this runbook

| Situation                                                               | Start here                               |
| ----------------------------------------------------------------------- | ---------------------------------------- |
| Bring the binary identity up on a fresh VPS, or re-issue the keypair    | [setup.md](setup.md)                     |
| Reload the identity into VPS tmpfs after a reboot or container recreate | [load.md](load.md)                       |
| Run the monthly workstation-side decrypt drill                          | [drills.md](drills.md)                   |
| Lost identity, lost custody copy, recovery from key drift               | [recovery.md](recovery.md)               |
| Plan a key rotation (new active keypair, old one retired)               | [rotation.md](rotation.md)               |
| App refuses to start, load script rejects the paste, drill fails        | [troubleshooting.md](troubleshooting.md) |

## References

- [ADR-0024](../../adr/0024-client-side-encryption-of-binary-attachments.md) — design, alternatives, consequences.
- [ADR-0020](../../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md) — operator-loaded-key precedent for the backup domain.
- [ADR-0022](../../adr/0022-binary-storage-b2-compliance-object-lock.md) — durability layer (unchanged by ADR-0024; bucket primitives operate on opaque bytes).
- [DATA.md §Layer 3](../../../DATA.md#layer-3--binary-attachments-provider-enforced-durability--client-side-encryption) — bird's-eye map across all three data layers.
- [docs/ops/backup/](../backup/overview.md) — sibling runbook for the backup identity.
- [Key custody](../index.md#key-custody) — where the identity lives off the VPS, shared with the backup identity.
