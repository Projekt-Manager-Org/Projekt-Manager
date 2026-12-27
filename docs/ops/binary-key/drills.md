# Binary Attachment Key — Drills

Monthly operator-side decrypt drill. Proves a custody copy of the binary `age` identity still decrypts live B2 ciphertext — through the same recovery tool a disaster would use ([AC-441](../../spec/verification.md#1526-attachments), [AC-374](../../spec/verification.md#1526-attachments)). Same cadence as ADR-0020's Tier 2 monthly drill.

Concept map: [overview.md](overview.md). Design rationale: [ADR-0024 §Decision "Self-describing objects"](../../adr/0024-client-side-encryption-of-binary-attachments.md#decision).

## Why this exists

Every upload exercises the wrap path on the VPS, never a custody copy — and a reboot paste proves only that the entry parses and matches the recipient. A corrupted USB, a faded printout or a forgotten vault password stays invisible until a recovery needs the identity. The drill also proves the recovery tool, the read-only recovery key and the self-describing objects it reads — the path a Layer 2 restore depends on ([backup/recovery.md § 3](../backup/recovery.md#3-restore-into-production)).

A failed drill is a custody emergency — escalate per [recovery.md § Drill-failure escalation](recovery.md#3-drill-failure-escalation).

## Procedure

The recovery tool runs on the operator workstation, read-only: no database, nothing written to B2. [scripts/ops/drill-binary-key.sh](../../../scripts/ops/drill-binary-key.sh) does the bookkeeping; the browser, the pastes and the judgement stay with you.

**Prerequisites:** the [operator scripts' prerequisites](../index.md#operator-scripts) — over SSH the script reads the sample's object key from the database, the deployed recipients and the storage location — and the read-only recovery key from the password manager ([object-storage-provisioning.md § Recovery key](../object-storage-provisioning.md#recovery-key-read-only)).

**One-time setup:** a dedicated drill customer and project in the app (e.g. the operating company as customer, project `Betrieb – Schlüsselprobe`). Samples never go under a real customer: each upload is visible to the project's members and leaves permanent audit entries in that customer's record.

```bash
scripts/ops/drill-binary-key.sh
```

It walks you through, in order:

1. **Upload** a fresh photo or small PDF to the drill project, after the script started, then Enter. It names the sample it found — the newest upload — as `Sample: <filename> — <object key>`.
2. **Delete** that attachment in the app, then Enter: the drill reads a version behind a delete marker, as a disaster restore does, and the Papierkorb purges the sample after `L` days ([architecture.md §12.2](../../spec/architecture.md#122-company-configurable-settings)).
3. **Which keyring copy** you will paste — this month's per [§ Cycle the custody copies](#cycle-the-custody-copies), the load-bearing choice. Enter takes the password manager.
4. **The B2 read-only recovery key**, keyID then `applicationKey` (hidden).
5. **The binary keyring** from that copy — its `AGE-SECRET-KEY-…` lines, not the backup identity — pasted last. It must hold exactly the deployed active and retired recipients; a difference is named and stops the drill ([troubleshooting.md § Keyring mismatch](troubleshooting.md#keyring-mismatch)). The sample proves only the active key; this check covers the retired ones.

It then runs the recovery tool for the one key and shows the recovered file's type. Open the file it names and answer `y` if it is what you uploaded; the AES-GCM tag already proves integrity, this proves it is the right object. A `failed` entry carries the reason — see [troubleshooting.md § Drill failure](troubleshooting.md#drill-failure-on-the-workstation). The working directory is removed on exit.

## Recording the result

Record the script's `Record:` line (date, sample key, custody copy label, verdict, workstation `age` and `node` versions), printed on pass and failure, per [Operations record](../index.md#operations-record); for a fail, add the `failed:` or `missing:`/`unlisted:` lines it printed.

Cadence: first working day of each month. A missed month is not a failure — run it as soon as noticed.

## Cycle the custody copies

One copy per drill, in turn: the password-manager entry, then each off-system copy the operating company keeps ([Key custody](../index.md#key-custody)). Drilling only one never exercises the others; a year later the paper copy could be unreadable and you'd never know. Password manager + two off-system copies = each exercised every three months; without off-system copies, every drill loads the password-manager entry.
