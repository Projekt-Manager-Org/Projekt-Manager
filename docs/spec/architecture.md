# External Constraints and Configuration

This file holds the constraints imposed from outside the project (§11) and the configuration boundaries with the `[C]` catalogue (§12). How the code is organized: [ARCHITECTURE.md](../../ARCHITECTURE.md).

---

## 11. External Constraints

| Constraint                                                                                                                                                        | Source                                                                                                                   | Met by                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Modules with a clear separation of concerns; data moves between them over open standards                                                                          | [kickoff § Done when](../project/kickoff.md#done-when-final-product)                                                     | [ARCHITECTURE.md § Architecture Overview](../../ARCHITECTURE.md#architecture-overview); formats of data leaving the system: [data-model.md](data-model.md)                                                                                             |
| End-to-end tests are defined and executed on all integrations (CI)                                                                                                | [kickoff § Done when](../project/kickoff.md#done-when-final-product)                                                     | [ARCHITECTURE.md § CI/CD Pipeline](../../ARCHITECTURE.md#cicd-pipeline): nightly, not a PR gate ([ADR-0027](../adr/0027-continuous-dependency-updates-with-supply-chain-scanning.md#2026-07-25--e2e-is-not-a-pr-gate))                                 |
| Deployment is semi-automated, with the operator in the loop; no continuous delivery                                                                               | [kickoff § Done when](../project/kickoff.md#done-when-final-product), [§ Not Doing](../project/kickoff.md#not-doing)     | [AC-31](verification.md#156-deployment), [ADR-0012](../adr/0012-manual-pull-based-deploy-over-wireguard.md)                                                                                                                                            |
| Runs on rented hosting; the company has no server hardware                                                                                                        | [kickoff § Target environment](../project/kickoff.md#target-environment)                                                 | [ADR-0003](../adr/0003-deployment-infrastructure-vps-docker-compose-github-actions.md)                                                                                                                                                                 |
| Users are non-technical; they work in a browser on Windows PCs and Android phones; local installs are generally avoided, an installed web app (PWA) is acceptable | [kickoff § Target environment](../project/kickoff.md#target-environment)                                                 | [AC-849](verification.md#1520-branding); accepted file types: [data-model.md §5.13](data-model.md#513-attachment); the one local install, the VPN client: [ADR-0008](../adr/0008-vpn-first-network-access.md), [AC-49](verification.md#156-deployment) |
| Email arrives in an external email client; the system does not connect to it                                                                                      | [kickoff § Target environment](../project/kickoff.md#target-environment), [§ Not Doing](../project/kickoff.md#not-doing) | Email text is pasted: [verification.md §15.18](verification.md#1518-email-data-intake)                                                                                                                                                                 |
| User-facing text is German; internals and developer information are English                                                                                       | [kickoff § Done when](../project/kickoff.md#done-when-final-product)                                                     | [CONTRIBUTING.md § Code Style](../../CONTRIBUTING.md#code-style)                                                                                                                                                                                       |

---

## 12. Configuration Boundaries

### 12.2 Company-Configurable Settings

The `[C]` values. A deployment changes one through the env var or the place its entry names; an entry naming neither is a source constant — a code change and a redeploy.

- Branding — what each value reaches:
  - App name — the header wordmark, the login heading, the page title where [ui/index.md §8.1.2](ui/index.md#812-authenticated-state) names nothing else, the installed app's name, and the title of a push notification that carries none.
  - Short name — the installed app's home-screen label.
  - Footer brand line — the application footer. Not the invoice footer text ([data-model.md §5.17](data-model.md#517-company-profile-entity)).
  - Shell theme color — the browser and installed-app chrome.
  - Shell background color — the installed app's splash.
  - Brand accent — one value per theme, on primary actions, links, focus rings, selection highlights and form input indicators.
  - Generic mark colors — the header mark while no logo is configured.
  - Logo — optional; the header mark at every width and the invoice issuer block ([AC-850](verification.md#1520-branding)). Used on the invoice only when it names, by an absolute same-origin path, a PNG or JPEG file of at most 2 MB under the served `brand/` directory. A deployment ships its own; this generalized system ships none ([ADR-0001](../adr/0001-generalized-system-with-configurable-customer-specifics.md)).
- Favicon and installed-app icons — files, not values: a deployment replaces them.
- Workflow state configuration — labels, colors, order, count, late thresholds, collapse tiers ([index.md §3](index.md#3-workflow-states)).
- German UI and error strings.
- Date and locale display settings.
- Password policy — [data-model.md §5.3](data-model.md#53-user-entity).
- Nightly session end — [data-model.md §5.4](data-model.md#54-session).
- Role set and per-role permission matrix — [index.md §4.2](index.md#42-roles), [api.md §14.3](api.md#143-authorization-rules).
- Backup schedule — the times backups start, each followed by its drill ([AC-616](verification.md#1522-backup-and-recovery)).
- Backup freshness thresholds — full days of age of the last backup and of the last drill beyond which the backup badge turns amber and red ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)). Defaults: backup amber 2 / red 4, drill amber 14 / red 30.
- Backup public recipient — the operator's post-quantum `age` public recipient every backup is encrypted to ([AC-167](verification.md#1522-backup-and-recovery), [AC-797](verification.md#1526-attachments), [ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)). No default; required in production ([AC-774](verification.md#1522-backup-and-recovery)). Env var: `BACKUP_AGE_RECIPIENT`.
- Audit retention window — default 90 days ([AC-632](verification.md#1523-audit-log)). Env var: `AUDIT_RETENTION_WINDOW_DAYS`.
- Audit entry text — the German text each audit entry shows in the activity feed ([ui/workflow-views.md §8.4.1](ui/workflow-views.md#841-activity-feed)) and the Aktivität view ([ui/management.md §8.13](ui/management.md#813-audit-view)).
- Realtime heartbeat — used by [AC-275](verification.md#1528-realtime-events), [AC-27](verification.md#154-authentication) and [AC-885](verification.md#154-authentication). Default 25 s, from 1 s to 25 s. Env var: `SSE_HEARTBEAT_INTERVAL_MS`.
- Audit page size — entries per page of the activity feed and the Aktivität view ([AC-628](verification.md#1523-audit-log)).
- Rate limits — attempts per client address per minute ([AC-772](verification.md#154-authentication)): sign-in 5 in production, env var `LOGIN_RATE_LIMIT_MAX`; password change 5, source constant.
- Attachment size caps — of an uploaded original, default 1 MB; of a video, default 20 MB; and of a thumbnail, default 200 KB ([data-model.md §5.13](data-model.md#513-attachment)).
- Bulk-download caps — files and summed size per request, default 20 files and 20 MB, the size at least the largest attachment size cap ([AC-415](verification.md#1526-attachments)).
- Takeout staging TTL — default 24 hours ([AC-589](verification.md#1514-data-exchange)). Env var: `TAKEOUT_STAGING_TTL_MINUTES`.
- Takeout staging directory — where export jobs keep their plaintext archive; disk-backed in production ([AC-773](verification.md#1527-configuration-and-feature-manifest)). Env var: `TAKEOUT_STAGING_DIR`.
- Mobile-warning breakpoint — below it the Export dialog warns of large transfers ([ui/daten.md §8.11](ui/daten.md#811-daten-view)). Default 480 CSS px.
- Orphan-reaper TTL — default 15 minutes, at least 2 ([AC-408](verification.md#1526-attachments), [AC-798](verification.md#1526-attachments)). Env var: `ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES`.
- Storage capacity declaration — the stored volume the bucket is provisioned for, in GB of 1024³ bytes ([AC-667](verification.md#1533-threshold-monitor), [AC-669](verification.md#1533-threshold-monitor)). No default. Env var: `STORAGE_QUOTA_GB`.
- Threshold-monitor policy — warn band, default 80% of the declared capacity; clear line, default 2 points below it; sweep interval, default 15 minutes; re-notify window, default 24 hours ([§15.33](verification.md#1533-threshold-monitor)).
- Worker self-delete grace — default 15 minutes ([AC-411](verification.md#1526-attachments)).
- Attachment label names — the German name of each label ([data-model.md §5.13](data-model.md#513-attachment)): `angebot` → `Angebot`, `auftragsbestaetigung` → `Auftragsbestätigung`, `rechnung` → `Rechnung`, `aufmass` → `Aufmaß`, `foto` → `Foto`, `sonstiges` → `Sonstiges`.
- Photo encoding parameters — longest edge and quality of the image and of its thumbnail ([AC-829](verification.md#1526-attachments)).
- Video encoding parameters — shorter edge, default 720 pixels, and target bitrate, default 2.5 Mbit/s ([AC-918](verification.md#1526-attachments)).
- Compliance retention `R` and Papierkorb window `L`, in days — set on the bucket by the operator, not by the system; the system refuses to start unless `R ≤ L` ([AC-236](verification.md#1526-attachments), [ADR-0022](../adr/0022-binary-storage-b2-compliance-object-lock.md)). The Papierkorb keeps a hidden attachment for `L` ([AC-426](verification.md#1526-attachments)).
- Binary attachment public recipient — the operator's post-quantum `age` public recipient every attachment key is wrapped for ([AC-400](verification.md#1526-attachments), [AC-797](verification.md#1526-attachments), [ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)). Required, no default. Env var: `BINARY_AGE_RECIPIENT`.
- Binary attachment retired recipients — the public recipients of retired binary keypairs, of either key type (X25519 or post-quantum), unwrap only ([AC-438](verification.md#1526-attachments), [ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md) § Key rotation). Comma-separated, whitespace around entries ignored; an empty or malformed entry fails validation ([AC-231](verification.md#1527-configuration-and-feature-manifest)); a duplicate, or the active recipient, has no effect. Default empty. Env var: `BINARY_AGE_RETIRED_RECIPIENTS`.
- Invoice lock period — days from write ([AC-710](verification.md#1530-invoices), [ADR-0026](../adr/0026-invoices-immutability-and-zugferd.md)). An integer ≥ 0; 0 writes no lock. Default 3650 in production, 0 elsewhere. Env var: `INVOICE_OBJECT_LOCK_DAYS`.

**Not `[C]`.** Not company settings: deployment wiring, secrets, run modes and the LLM model; how often a reaper or the bucket-orphan prune runs, and the prune's grace window. A value a company would need to change belongs in the list.

### 12.6 Feature Manifest and Operator Confidence

An optional feature runs only while every value it needs is set:

| Feature                 | Needs                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push notifications      | `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`                                                                                                                          |
| Email extraction        | `OPENROUTER_API_KEY` ([AC-738](verification.md#1518-email-data-intake))                                                                                       |
| First-run administrator | `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_PASSWORD`                                                                                                        |
| Backup                  | `BACKUP_STORAGE_ACCESS_KEY`, `BACKUP_STORAGE_SECRET_KEY`, `BACKUP_STORAGE_ENDPOINT`, `BACKUP_STORAGE_REGION`, `BACKUP_STORAGE_BUCKET`, `BACKUP_AGE_RECIPIENT` |
| Outside alarm           | `ALARM_PING_URL` ([AC-970](verification.md#1536-outside-alarm), [AC-971](verification.md#1536-outside-alarm))                                                 |

Backup is not optional in production ([AC-774](verification.md#1522-backup-and-recovery)). A deploy refuses an invalid configuration ([AC-231](verification.md#1527-configuration-and-feature-manifest)); each start reports which features run ([AC-230](verification.md#1527-configuration-and-feature-manifest)).
