# UI Specification

Section 8 of the [product spec](../index.md): UI surface. Split into per-subsystem pages; this file carries the overall shell (§8.1 Layout, §8.7 Navigation) and the sub-TOC.

## Structure

| File                                       | Sections                 | Contents                                                                                                       |
| ------------------------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| **index.md** (this file)                   | §8.1, §8.7               | Shell: top-level layout states, navigation matrix, user menu                                                   |
| **[workflow-views.md](workflow-views.md)** | §8.2–§8.4                | Kanban, Calendar, Project Detail Panel                                                                         |
| **[management.md](management.md)**         | §8.8–§8.10, §8.13, §8.14 | Project, Customer, and User management tabular CRUD views; global Audit View; Notification Rules View          |
| **[daten.md](daten.md)**                   | §8.11                    | Daten view — export of the deployment, storage usage                                                           |
| **[email-intake.md](email-intake.md)**     | §8.12                    | Email Data Intake — modal LLM extraction to customer + project                                                 |
| **[project-detail.md](project-detail.md)** | §8.15                    | Project Detail Page — dedicated `/projects/:id` route with messages, attachments and per-project invoice block |
| **[invoices.md](invoices.md)**             | §8.16                    | Invoices View — list, export, draft form, invoice viewer, company profile                                      |

---

## 8.1 Layout

The application has two top-level layout states depending on authentication, and a third while the server does not say which one applies.

### 8.1.1 Unauthenticated State

The login screen shows the app name, `Benutzername` and `Passwort` inputs, an `Anmelden` button and an error area, and below them a `Lizenzen` link to the licence notices of the third-party code in the browser app. Behavior: [verification.md §15.4](../verification.md#154-authentication).

### 8.1.2 Authenticated State

```
┌──────────────────────────────────────────────────────────┐
│  Header: App Name  |  Navigation (§8.7)                  │
│                                    [Maria Schmidt ▾]     │
├──────────────────────────────────────────────────────────┤
│ [Upload bar — only while uploads run or have failed]     │
├──────────────────────────────────────────────────────────┤
│ [Connection notice — only without the server]            │
├──────────────────────────────────────────────────────────┤
│ [Mutation error banner — only after a failed change]    │
├──────────────────────────────────────────────────────────┤
│                                                          │
│                     Active View                          │
│                                                          │
├──────────────────────────────────────────────────────────┤
│  Footer: configurable text [C]             Daten: 1,20 GB│
└──────────────────────────────────────────────────────────┘
```

- **Page title** (browser tab): the navigation label ([§8.7.1](#871-views)) on a view, number and title on a project's page, the number on an invoice's page; the app name while none of these is shown, the login screen included.
- **Header**: brand mark, app name **[C]**, navigation ([§8.7](#87-navigation)).
- **Brand mark** (decorative): the configured logo **[C]**, or the generic mark while none is configured or it fails to load ([architecture.md §12.2](../architecture.md#122-company-configurable-settings)).
- **Backup badge**, for `backup:read` holders ([AC-612](../verification.md#1522-backup-and-recovery)): one icon in the header whose colour and a second visible cue show the state ([AC-785](../verification.md#1522-backup-and-recovery)); hovering or tapping it shows the label, followed by the last backup run's time (`lastBackupAt`, `HH:mm EEE dd.MM.yyyy`) when there is one. The first row whose condition holds wins; fields are the backup status ([data-model.md §5.9](../data-model.md#59-backup-status)), thresholds are **[C]** ([architecture.md §12.2](../architecture.md#122-company-configurable-settings)):

  | Condition                                                                 | Colour | Label                                        |
  | ------------------------------------------------------------------------- | ------ | -------------------------------------------- |
  | The database holding the backup status is unreachable                     | grey   | `Status unbekannt`                           |
  | No backup run yet                                                         | red    | `Backup: noch nie ausgeführt`                |
  | The last backup run failed                                                | red    | `Backup: fehlgeschlagen`                     |
  | The last drill failed                                                     | red    | `Drill: fehlgeschlagen`                      |
  | No drill yet                                                              | red    | `Drill: noch nie ausgeführt`                 |
  | The last backup run is more full days old than the backup red threshold   | red    | `Backup: veraltet`                           |
  | The last drill is more full days old than the drill red threshold         | red    | `Drill: überfällig`                          |
  | The last status-mirror write failed                                       | amber  | `Backup: Statuskopie fehlgeschlagen`         |
  | The last backup run is more full days old than the backup amber threshold | amber  | `Backup: wird alt`                           |
  | The last drill is more full days old than the drill amber threshold       | amber  | `Backup: aktuell, Drill-Schlüssel neu laden` |
  | Otherwise                                                                 | green  | `Backup: aktuell`                            |

- **User menu**: the signed-in user's `displayName` (initials at most 768 px wide), opening the user menu ([§8.7.2](#872-user-menu)).
- **Upload bar**: one for the uploads to all projects, directly below the header. While any runs: `2 von 5 · 40 %` — arrived, all, share done ([AC-916](../verification.md#1526-attachments)). While they wait for the connection, below it: `Verbindung unterbrochen. Die Uploads gehen von selbst weiter, solange die App offen bleibt.` ([AC-968](../verification.md#1526-attachments)). Then each failed upload with file name, reason, `Erneut versuchen` and `Verwerfen` ([AC-832](../verification.md#1526-attachments)); a file over the size cap only with `Verwerfen` ([AC-831](../verification.md#1526-attachments)).
- **Connection notice** ([AC-969](../verification.md#1528-realtime-events)): `Keine Verbindung seit 14:32 Uhr. Neuere Änderungen fehlen. Die App verbindet sich von selbst wieder.`; unless that is today `Keine Verbindung seit 31.12.2026, 14:32 Uhr. …`
- **Mutation error banner**: the message of a failed change made outside a dialog — to a project, the theme, push muting — or in a form, dialog or user panel that was left before the answer ([AC-755](../verification.md#1515-navigation-and-interaction)) — with a dismiss button. Also `Abmelden fehlgeschlagen – Sie sind noch angemeldet. Bitte erneut versuchen.` ([AC-883](../verification.md#154-authentication)). Dialogs and other views, while open, show their own failures in place.
- **Question before unsaved input is dropped** ([AC-877](../verification.md#1515-navigation-and-interaction)): `Nicht gespeicherte Eingaben verwerfen?` with `Weiter bearbeiten`, which stands out, has the focus and which Escape chooses too, and `Verwerfen`. While a save has been running for 10 seconds, instead: `Das Speichern ist noch nicht bestätigt. Trotzdem verlassen? Was nicht gespeichert wurde, geht verloren.` with `Weiter bearbeiten`, likewise, and `Verlassen`.
- **Question before signing out ends running uploads** ([AC-880](../verification.md#1526-attachments)): `Es laufen noch Uploads. Trotzdem abmelden?` with `Angemeldet bleiben`, which stands out, has the focus and which Escape chooses too, and `Abmelden`.
- Reloading, closing or otherwise leaving the page shows the browser's own question instead of these two ([AC-879](../verification.md#1515-navigation-and-interaction)).
- **Below a field that saves when the user leaves it** — a project's title, estimated value and notes, a user's display name and email: `Inzwischen geändert: „…“` with the value another user stored ([AC-881](../verification.md#1515-navigation-and-interaction)); `Wird beim Verlassen des Feldes gespeichert` while it holds changed text to be saved and none of the following shows; `Wird gespeichert…` once a save has taken half a second; `Gespeichert` after a save, until the value or the text changes again; `Nicht gespeichert` with `Erneut speichern` after a failed save ([AC-882](../verification.md#1515-navigation-and-interaction)).
- **In a form saved after another user's change** ([AC-379](../verification.md#1517-data-integrity)): the message `Inzwischen geändert – Ihre Eingaben sind noch nicht gespeichert. Bitte prüfen und erneut speichern.`, and `Gespeichert: …` below each field both changed. The address counts as one field, and so do the lines of a draft.
- **Footer** (desktop only): footer brand line **[C]**, and, for `data:export` holders, the storage badge: `Daten:` with the visible total; hovering it shows both totals ([daten.md §8.11.3](daten.md#8113-speichernutzung)).
- **Activity dock**: a collapsible panel directly above the Footer, for callers holding `audit:read`; absent on phones and on the Aktivität view. Header button `Aktivität (Alt+A)` ([AC-640](../verification.md#1532-activity-dock)). It lists audit entries ([AC-863](../verification.md#1523-audit-log)) one per line — `Aktor · Projekt · Beschreibung`, or without a project `Aktor · Kunde Huber GmbH · Beschreibung` ([AC-641](../verification.md#1523-audit-log)), the time at the right, as in the activity feed ([workflow-views.md §8.4.1](workflow-views.md#841-activity-feed)) — with no `Details anzeigen`; then `Ältere anzeigen`.

If the app crashes, a page with `Es ist ein Fehler aufgetreten.` and `Neu laden` replaces it.

### 8.1.3 Server Not Reachable

`Der Server ist gerade nicht erreichbar.` and `Die App öffnet sich von selbst, sobald die Verbindung steht.` ([AC-975](../verification.md#154-authentication)). Between them, if the request for the app's page got no answer at all: `Ist das VPN eingeschaltet?`, or `Dieses Gerät hat keine Internetverbindung.` if the browser reports that. An app that is already open stays open.

---

## 8.7 Navigation

The authenticated layout navigates between the views below. Behavior: [verification.md §15.15](../verification.md#1515-navigation-and-interaction).

### 8.7.1 Views

`Access` is the declared rule, `Roles` is that rule resolved against the default role matrix ([api.md §14.3](../api.md#143-authorization-rules)), and `Landing` is the post-login view for a caller holding that role alone — see the first-match note below the table for multi-role callers.

<!-- CHECKED:nav-matrix:START — mirrors ROUTES and LANDING_ORDER (src/config/routes.ts), pinned by src/config/__tests__/routes.test.ts. Edit the route table, then this block. -->

| Path                  | Label                | Access                          | Roles                     | Landing       |
| --------------------- | -------------------- | ------------------------------- | ------------------------- | ------------- |
| `/meine-projekte`     | "Meine Projekte"     | Role: worker                    | worker                    | worker        |
| `/kanban`             | "Kanban"             | Role: owner, office, worker     | owner, office, worker     | owner, office |
| `/calendar`           | "Kalender"           | Role: owner, office, worker     | owner, office, worker     | —             |
| `/projects`           | "Projekte"           | Role: owner, office, bookkeeper | owner, office, bookkeeper | —             |
| `/customers`          | "Kunden"             | Role: owner, office, bookkeeper | owner, office, bookkeeper | —             |
| `/rechnungen`         | "Rechnungen"         | `invoice:read`                  | owner, office, bookkeeper | bookkeeper    |
| `/users`              | "Benutzer"           | `user:manage`                   | owner                     | —             |
| `/daten`              | "Daten"              | `data:export`                   | owner, office             | —             |
| `/audit`              | "Aktivität"          | `audit:read`                    | owner, office             | —             |
| `/benachrichtigungen` | "Benachrichtigungen" | `notifications:manage`          | owner                     | —             |

**Landing is first-match over this order:** worker → `/meine-projekte`; owner / office → `/kanban`; bookkeeper → `/rechnungen`. A caller holding several roles takes the first rule that matches.

<!-- CHECKED:nav-matrix:END -->

Parametrized routes (`/projects/:id`, `/rechnungen/:id`) are deep-link targets rather than nav entries and are omitted above; their gating is specified with the surface itself ([project-detail.md §8.15](project-detail.md#815-project-detail-page), [invoices.md §8.16.3](invoices.md#8163-invoice-viewer)).

**Per-view notes.** What the table cannot carry:

- **"Meine Projekte"** — the worker's active projects, grouped ([AC-855](../verification.md#1515-navigation-and-interaction)); each group heading shows its count, an empty group is hidden, and with no assigned project the view reads `"Keine zugewiesenen Projekte."`. Each row shows number, title, state, planned dates, customer and, on a project unread for the user, `Neu` ([AC-960](../verification.md#1524-notifications)), and opens `/projects/:id`. Load failure: [AC-839](../verification.md#151-workflow-board), [AC-932](../verification.md#1524-notifications).
- **"Kanban"**, **"Kalender"** — a worker sees only their assigned projects ([AC-768](../verification.md#1521-role-scoping)).
- **"Rechnungen"** — the invoice register and the company profile; see [invoices.md §8.16](invoices.md#816-invoices-view).
- **"Daten"** — includes the deployment-wide storage usage row ([daten.md §8.11.3](daten.md#8113-speichernutzung)).

**Grouping.** "Rechnungen", "Benutzer", "Daten", "Aktivität" and "Benachrichtigungen" are secondary. A caller who sees two or more of them finds them under "Verwaltung"; a single one shows inline with the primary entries (bookkeeper: "Rechnungen"). The grouping holds at every viewport width.

A view the caller may not access is absent from navigation ([AC-75](../verification.md#1515-navigation-and-interaction)); opened by URL, it shows the not-permitted surface and keeps the URL. A control the caller may not use is hidden; one they may use is shown ([AC-852](../verification.md#1521-role-scoping)). Who may do what: [api.md §14.3](../api.md#143-authorization-rules).

Opening a push ([AC-652](../verification.md#1524-notifications)) shows its view in the app window used last, or in a new window if none is open.

### 8.7.2 User Menu

The user menu, opened from the header, offers:

- "Darstellung" — the theme selector: "Hell" (`light`), "Dunkel" (`dark`), "Systemstandard" (`system`) ([verification.md §15.19](../verification.md#1519-theming)).
- "Push-Benachrichtigungen" — for this device ([verification.md §15.24](../verification.md#1524-notifications)): `Push-Benachrichtigungen aktivieren` or `Gerät abmelden` ([AC-861](../verification.md#1524-notifications)); the `Stummschalten` toggle. A hint takes the place of `Push-Benachrichtigungen aktivieren` when the browser blocks push, and of the whole group when it lacks push.
- "Passwort ändern" — opens a password change form (current password, new password, confirmation)
- "Abmelden" ([AC-25](../verification.md#154-authentication))

---

_Cross-references: [index.md](../index.md) for workflow states and roles, [data-model.md](../data-model.md) for entity definitions, [api.md](../api.md) for permissions and error categories, [verification.md](../verification.md) for acceptance criteria._
