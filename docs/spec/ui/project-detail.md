# UI: Project Detail Page

Section 8.15 of the [product spec](../index.md) — the full-page view of one project at `/projects/:id`. The detail panel ([workflow-views.md §8.4](workflow-views.md#84-project-detail-panel)) is the quick-glance overlay on the board and calendar.

Shell and navigation live in [index.md](index.md); cross-cutting interaction rules (in-flight lock, error handling, dialogs) in [verification.md §15.15](../verification.md#1515-navigation-and-interaction).

---

## 8.15 Project Detail Page

Reached by URL, from a project list row ([AC-496](../verification.md#1512-projects)), from the panel's `Öffnen` ([AC-207](../verification.md#1512-projects)), and from the board and calendar where the panel does not open ([workflow-views.md §8.4](workflow-views.md#84-project-detail-panel)). Access: [AC-509](../verification.md#1512-projects). Controls: [index.md §8.7.1](index.md#871-views).

### 8.15.1 Layout

```
┌──────────────────────────────────────────────────────────┐
│ Header — number, title, status badge; actions            │
├──────────────────────────────────────────────────────────┤
│ Core fields — customer, Baustelle, dates, value, notes   │
├──────────────────────────────────────────────────────────┤
│ Messages (§8.15.12)                                      │
├──────────────────────────────────────────────────────────┤
│ Assigned workers                                         │
├──────────────────────────────────────────────────────────┤
│ Attachments — photo gallery, binary list; Papierkorb tab │
├──────────────────────────────────────────────────────────┤
│ Invoice (§8.15.11)                                       │
├──────────────────────────────────────────────────────────┤
│ Activity feed — scoped to this project (see §8.4.1)      │
└──────────────────────────────────────────────────────────┘
```

- **Header** — number; title, editable in place ([AC-480](../verification.md#1512-projects)); status badge; `Archiviert` badge and notice on an archived project ([AC-820](../verification.md#1512-projects)). Actions: `Alle herunterladen` — the ready attachments as one ZIP ([AC-801](../verification.md#1526-attachments), [AC-804](../verification.md#1526-attachments), [AC-805](../verification.md#1526-attachments), [AC-806](../verification.md#1526-attachments)); `Archivieren` on an active project, `Wiederherstellen` and `Endgültig löschen` on an archived one ([AC-497](../verification.md#1512-projects), [AC-498](../verification.md#1512-projects), [AC-505](../verification.md#1512-projects), [AC-814](../verification.md#1512-projects)).
- **Camera button** — on touch devices, for a caller who may upload (§8.15.4).

### 8.15.2 Core Fields

`Baustelle` and `Termine` are bordered buttons, estimated value and notes input fields, for a caller who may edit them; otherwise, and on an archived project, plain text ([AC-906](../verification.md#1512-projects)), `—` when empty.

- **Customer** — name; phone and email as links, for a worker on a soft-deleted project the name only ([AC-542](../verification.md#1521-role-scoping)). A caller who may open the Kunden view also gets `Kundendaten öffnen`, which opens the customer's form there ([management.md §8.9.3](management.md#893-edit-customer)).
- **`Baustelle` line** — the site address, or its fallback ([AC-489](../verification.md#1512-projects), [AC-490](../verification.md#1512-projects)), with one map link ([AC-283](../verification.md#1512-projects)); the same on the panel. Clicking the address opens a dialog with the Baustelle group and `Speichern` ([AC-483](../verification.md#1512-projects), [AC-484](../verification.md#1512-projects), [AC-485](../verification.md#1512-projects), [AC-816](../verification.md#1512-projects), [AC-488](../verification.md#1512-projects), [AC-510](../verification.md#1512-projects)).
- **`Termine`** — planned start and end as one range. Clicking it opens a dialog with `Beginn`, `Ende` and `Speichern` ([AC-480](../verification.md#1512-projects), [AC-873](../verification.md#1512-projects); valid combinations: [AC-482](../verification.md#1512-projects)). Clearing only the start clears the end too. After a refused or failed save the dialog stays open with the entered dates and the message.
- **Estimated value, notes** — editable in place ([AC-480](../verification.md#1512-projects)); the value as [AC-821](../verification.md#1515-navigation-and-interaction) says. Like the title, they keep changed text ([AC-881](../verification.md#1515-navigation-and-interaction), [AC-882](../verification.md#1515-navigation-and-interaction)).

### 8.15.3 Assigned-Worker Editor

The assigned workers as chips, each with a remove control, and an add control offering the active users with the worker role ([AC-481](../verification.md#1512-projects)).

### 8.15.4 Photo Gallery

The project's photo and video attachments ([AC-409](../verification.md#1526-attachments)) as thumbnails, a video's with a ▶ sign, or with ▶ and its upload date if it has no thumbnail. A thumbnail opens the original in a lightbox, where a video plays ([AC-921](../verification.md#1526-attachments), [AC-922](../verification.md#1526-attachments)).

- **Upload** — with `attachment:write`: drop zone and file browse, plus camera capture, photos only, on camera-capable devices. CTA copy **[C]** ([architecture.md §12.2](../architecture.md#122-company-configurable-settings)). Photos are labeled `Foto`, videos `Sonstiges`. Progress and failures: the upload bar ([index.md §8.1.2](index.md#812-authenticated-state)). Behavior: [AC-829](../verification.md#1526-attachments), [AC-830](../verification.md#1526-attachments), [AC-918](../verification.md#1526-attachments), [AC-919](../verification.md#1526-attachments), [AC-920](../verification.md#1526-attachments), [AC-831](../verification.md#1526-attachments), [AC-832](../verification.md#1526-attachments), [AC-827](../verification.md#1526-attachments).
- **Files that did not arrive** — a notice above the upload area, for every type alike: `Diese Dateien wurden nicht hochgeladen. Bitte erneut hinzufügen.`, each file's name and time, and `Ausblenden` ([AC-875](../verification.md#1526-attachments), [AC-876](../verification.md#1526-attachments)).
- **Per photo or video** — delete (§8.15.6); `Herunterladen` in the lightbox ([AC-416](../verification.md#1526-attachments)).
- **Load failure** — [AC-808](../verification.md#1526-attachments).
- **Unavailable content** — a placeholder in place of the photo or video, naming the reason ([AC-436](../verification.md#1526-attachments)).

### 8.15.5 Binary List

The project's binary attachments — PDF, DOCX ([AC-409](../verification.md#1526-attachments)) — as a table: file name, label, uploader, upload time, `Herunterladen` ([AC-416](../verification.md#1526-attachments)).

- **Upload** — with `attachment:write`: a file picker and a label dropdown with every label but `Foto` ([data-model.md §5.13](../data-model.md#513-attachment)), default `Sonstiges`. Progress and failures: the upload bar ([index.md §8.1.2](index.md#812-authenticated-state)). Behavior: [AC-831](../verification.md#1526-attachments), [AC-832](../verification.md#1526-attachments), [AC-827](../verification.md#1526-attachments). Files that did not arrive: as in §8.15.4.
- **Per file** — delete (§8.15.6).
- **Bulk download** — with at least one file selected, `Auswahl als ZIP` ([AC-801](../verification.md#1526-attachments), [AC-804](../verification.md#1526-attachments), [AC-805](../verification.md#1526-attachments), [AC-806](../verification.md#1526-attachments)).
- **Load failure** — as in §8.15.4.
- **Unavailable content** — the reason in the file's row ([AC-436](../verification.md#1526-attachments)).

### 8.15.6 Soft-Hide

The delete action moves an attachment to the Papierkorb (§8.15.10, [AC-419](../verification.md#1526-attachments)). Offered to owner and office on every attachment, to a worker on their own uploads within the self-delete grace window **[C]** ([AC-411](../verification.md#1526-attachments)), never to the bookkeeper, and to no one on an archived project ([AC-826](../verification.md#1512-projects)).

It asks first: a Yes / No dialog whose German warning names the Papierkorb, the Papierkorb window `L` **[C]** ([architecture.md §12.2](../architecture.md#122-company-configurable-settings)) during which restore is possible, and the permanent deletion after it ([AC-426](../verification.md#1526-attachments)).

### 8.15.10 Papierkorb Tab

Shown with `attachment:trash`; its badge counts the hidden attachments. Lists them ([AC-421](../verification.md#1526-attachments)) with file name, label, time since hiding as a German relative time (`"vor 1 Stunde"`), and a one-click restore without confirmation ([AC-422](../verification.md#1526-attachments)). Also available on archived projects ([AC-425](../verification.md#1526-attachments)).

- **States** — loading; forbidden; error with a German message and `Erneut versuchen`; ready, where an empty list reads `"Keine gelöschten Dateien"`.

### 8.15.11 Invoice

The project's invoices, for `invoice:read` holders. Behavior: [verification.md §15.30](../verification.md#1530-invoices).

- **List** — the columns, status labels, order and Storno grouping of [invoices.md §8.16.1](invoices.md#8161-list). Empty: `Noch keine Rechnungen`.
- **`Neue Rechnung`** — while the project is in `Rechnung fällig`; opens the draft form ([invoices.md §8.16.2](invoices.md#8162-draft-form)).
- **`Neue Abschlagsrechnung`** — while the project is in one of the states of [AC-941](../verification.md#1530-invoices); opens the draft form.
- **Draft row** — `Bearbeiten` opens the draft form. `Ausstellen` and `Verwerfen`, each after a confirmation previewing the draft ([AC-728](../verification.md#1530-invoices), [AC-937](../verification.md#1530-invoices), [AC-729](../verification.md#1530-invoices)). Behavior: [AC-689](../verification.md#1530-invoices), [AC-938](../verification.md#1530-invoices), [AC-939](../verification.md#1530-invoices), [AC-687](../verification.md#1530-invoices).
- **Issued invoice** — `PDF herunterladen` ([AC-711](../verification.md#1530-invoices)); `Stornieren`, with the confirmation of [invoices.md §8.16.3](invoices.md#8163-invoice-viewer).
- **Cancelled invoice, Storno** — `PDF herunterladen`.
- **Refused `Ausstellen`** — the missing fields, at the draft ([AC-948](../verification.md#1530-invoices), [AC-837](../verification.md#1530-invoices)); for the company profile with a link to its form.
- **`Alle Rechnungen anzeigen`** — the invoice list, filtered to this project.

### 8.15.12 Messages

```
Nachrichten
  Jan Nowak · 04.01.2027, 07:42
  Gerüst steht. Nordseite ist noch feucht.

  Petra Büro (Sie) · 04.01.2027, 09:15
  Ok. Der Kunde ist ab 14 Uhr da.

  [ Nachricht schreiben            ] [Senden]
  Strg+Enter sendet
```

Behavior: [verification.md §15.35](../verification.md#1535-project-messages).

- **List** — oldest first ([AC-898](../verification.md#1535-project-messages), [AC-899](../verification.md#1535-project-messages)); the user's own messages carry `(Sie)` ([AC-900](../verification.md#1535-project-messages)). At most half as high as the window, it scrolls inside: it opens at the newest message and follows new ones; once the user has scrolled up, only their own. Empty: `Noch keine Nachrichten`.
- **Input** — with `message:write`, not on an archived project ([AC-901](../verification.md#1535-project-messages)). `Senden` and Ctrl+Enter (Cmd+Enter on a Mac) send the text without blank space around it; Enter starts a new line. `Strg+Enter sendet` shows below it while no error does, except on touch devices. A text over the limit is not sent, and a message says so ([data-model.md §5.19](../data-model.md#519-project-message)). After a failed send the text stays, with the error message below it ([AC-902](../verification.md#1535-project-messages)).
- **Load failure** — [AC-904](../verification.md#1535-project-messages).

---

_Cross-references: [index.md](../index.md) for scope and assumptions, [data-model.md](../data-model.md) for the Attachment and Project Message entities, [workflow-views.md §8.4](workflow-views.md#84-project-detail-panel) for the quick-glance overlay, [verification.md](../verification.md) for acceptance criteria._
