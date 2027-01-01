# UI: Workflow Views

Sections 8.2–8.4 of the [product spec](../index.md) — the Kanban board, the Calendar, and the Project Detail Panel shared between them. Their behavior: [verification.md §15.1](../verification.md#151-workflow-board). Shell and navigation live in [index.md](index.md); cross-cutting interaction rules in [verification.md §15.15](../verification.md#1515-navigation-and-interaction).

---

## 8.2 Kanban View

### 8.2.1 Columns

One column per workflow state ([index.md §3](../index.md#3-workflow-states)). Each column header shows:

- the German state label and the card count;
- the number of late projects, `"N überfällig"`, if there are any ([AC-954](../verification.md#151-workflow-board));
- the number of projects unread for the user, `"N neu"`, if there are any ([AC-961](../verification.md#1524-notifications)).

The headers of action columns are tinted. When the board is too narrow for all its columns, they collapse by tier ([index.md §3](../index.md#3-workflow-states)), highest first; a click on a header toggles one column. A collapsed column shows its label and the numbers alone, and hides its cards ([AC-840](../verification.md#151-workflow-board)).

Load failure: [AC-839](../verification.md#151-workflow-board), [AC-932](../verification.md#1524-notifications).

### 8.2.2 Project Card

```
┌─────────────────────────────┐
│ 2026-042              [Neu] │
│ Fassadenanstrich Müller     │
│ Familie Müller              │
│ 14.04. – 18.04.2026         │
│ 10.04.2026                  │
│ seit 14 Tagen     [←]  [→]  │
└─────────────────────────────┘
```

- **Project number** and **title**.
- **`Neu`** — on a project unread for the user ([AC-960](../verification.md#1524-notifications)); an outline, so that late work stands out first.
- **Customer name**; `—` when none.
- **Planned dates** ([AC-845](../verification.md#151-workflow-board)), a range within one year without the year of its start; `"Kein Termin"` when none.
- **Entry date** — when the project entered its state.
- **Late** ([AC-953](../verification.md#151-workflow-board)) — a colored edge and the reason; dates in it are without the year:
  - `"seit X Tagen"`, the calendar days in the state;
  - in Geplant `"Beginn war 14.04."`, or `"Termin fehlt"` without a planned start;
  - in the state In Arbeit `"Ende war 18.04."`.
- **[←] [→]** backward and forward transition buttons ([AC-457](../verification.md#151-workflow-board), [AC-842](../verification.md#151-workflow-board)), for users holding `project:transition` ([api.md §14.3](../api.md#143-authorization-rules)).

### 8.2.3 Counters and Filters

Above the board:

- **`"N überfällig"`**, **`"N neu"`** — the counters ([AC-955](../verification.md#151-workflow-board), [AC-962](../verification.md#1524-notifications)). A click filters the board ([AC-956](../verification.md#151-workflow-board)); at zero a counter is muted and cannot be clicked.
- **`"X Projekte ohne Termin"`** — while the no-dates filter is active ([AC-925](../verification.md#151-workflow-board)).
- **`"Filter aufheben"`** — while any filter is active ([AC-959](../verification.md#151-workflow-board)).

One filter applies at a time. It expands the columns that hold a match, collapses the others and brings the first match into view ([AC-964](../verification.md#151-workflow-board)); the column headers count the projects shown. Opening a Project Detail Page keeps it ([AC-957](../verification.md#151-workflow-board)), any other view removes it ([AC-963](../verification.md#151-workflow-board)).

---

## 8.3 Calendar View

- Month view, opening on the current month, and a week view (`Monat` / `Woche`), each with previous / next navigation.
- Project bars and one-day blocks ([AC-455](../verification.md#151-workflow-board), [AC-456](../verification.md#151-workflow-board)) in the state color; weeks start on Monday.
- Below the calendar, the counter `"X Projekte ohne Termin"` ([AC-924](../verification.md#151-workflow-board), [AC-925](../verification.md#151-workflow-board)).
- **Load failure** — [AC-839](../verification.md#151-workflow-board).

---

## 8.4 Project Detail Panel

Above 768 px viewport width, a click on a project ([AC-847](../verification.md#151-workflow-board)) opens this panel over the board or calendar; the view stays visible behind it. Up to 768 px, and on a board filtered by `neu`, it opens the Project Detail Page: only there a mark ends ([AC-929](../verification.md#1524-notifications)).

Contents:

- Project number, title
- **`Öffnen`** — opens the Project Detail Page ([AC-207](../verification.md#1512-projects))
- Status badge in the state color, with the German label
- Customer: name, phone (clickable), email (clickable)
- `Baustelle` line, rendered as on the Project Detail Page ([project-detail.md §8.15.2](project-detail.md#8152-core-fields)), with a single map link
- **`Termine`**, edited as on the Project Detail Page ([project-detail.md §8.15.2](project-detail.md#8152-core-fields), [AC-7](../verification.md#151-workflow-board))
- Assigned workers (display names). Editing is on the Project Detail Page ([project-detail.md §8.15.3](project-detail.md#8153-assigned-worker-editor)).
- Estimated value, formatted as `8.500,00 €`
- Notes, read-only here; editable on the Project Detail Page ([project-detail.md §8.15.2](project-detail.md#8152-core-fields))
- Timestamps: created, last updated, status changed

### 8.4.1 Activity Feed

The detail panel lists the project's audit entries ([AC-631](../verification.md#1523-audit-log)) to callers holding `audit:read`. Each row shows:

- a German description of the change **[C]** ([architecture.md §12.2](../architecture.md#122-company-configurable-settings)), e.g. `Status geändert: Geplant → In Arbeit`;
- the actor: the user's current display name, `Benutzer` once that user is deleted, or `System` with its reason;
- the entity type;
- the time: date as in [AC-845](../verification.md#151-workflow-board), then `HH:mm`;
- `Details anzeigen` — the change's details ([AC-186](../verification.md#1523-audit-log)).

Below the rows, while older entries exist: `Ältere anzeigen` ([AC-628](../verification.md#1523-audit-log)). Empty: `Keine Aktivität`.
