# Verification

---

## 15. Acceptance Criteria

The system is accepted when all of the following are true. Each test cites the IDs of the criteria it verifies.

Every criterion carries exactly one tier marker:

- **`[crit]`** — **Critical**: a defect means data corruption, financial impact, authentication/authorization failure, data integrity violation, misleading state that causes wrong user decisions, or a user blocked from a legitimate task. Verified by automated test.
- **`[infra]`** — **Infrastructure**: a property of the deployed environment. Verified by deployment procedures or review — not by tests against the running system.

**A feature's level decides its ACs:** its core function — the job it exists for — is a `[crit]` AC; that a screen offers it is named in [ui/](ui/index.md); how exactly it works carries no AC, unless a flaw in it is `[crit]` by the definition above.

**One test layer per `[crit]` AC**, chosen by where its failure lives:

| Where the failure lives                                                                     | Test              |
| ------------------------------------------------------------------------------------------- | ----------------- |
| Inside one component or module                                                              | Unit or component |
| In the wiring: live updates, cross-view navigation, viewport breakpoints, real browser APIs | E2E               |
| In the server: API, persistence, background jobs                                            | Integration       |

**Exception: a save that can lose data without the server noticing,** because the wrong request is valid too, gets a component test of what the form sends and an integration test of what the server stores. The request between them gets one E2E test per API call, not per AC ([ADR-0014](../adr/0014-ac-tier-system-critical-vs-design.md#updates)).

**IDs.** An ID's meaning never changes, and an ID is never reused.

- Split → the old ID retires; every part gets a new ID.
- Narrow → the old ID retires; the narrowed text gets a new ID. A narrowed ID would keep stale citations resolving.
- Merge of duplicates → the survivor keeps its ID; the other retires. Dropping a clause that another AC states is such a merge: the ID stays.
- Delete → the ID retires.

**Shape.** One AC states one behavior, in one of these forms (EARS):

- `When <trigger>, the system <response>.`
- `If <unwanted condition>, the system <response>.`
- `While <state>, the system <response>.`
- `The system <property>.`

What an AC carries and where the rest goes: [index.md § Placement](index.md#placement).

### 15.1 Workflow Board

States, their order and per-state values: [index.md §3](index.md#3-workflow-states). What the screens show: [ui/workflow-views.md](ui/workflow-views.md).

- **AC-841** `[crit]`: The board shows every project that is not archived in the column of its state.
- **AC-839** `[crit]`: If loading the projects fails, the system shows on the board, in the calendar and in Meine Projekte a German error message and `Erneut versuchen`, which reloads them — not an empty view; projects already loaded stay visible.
- **AC-454** `[crit]`: The board orders each column's cards by entry date, oldest first.
- **AC-840** `[crit]`: When a user clicks a collapsed column, the system shows its cards.
- **AC-788** `[crit]`: While the board's columns do not fit its width, the system lets the user scroll horizontally to every column.
- **AC-847** `[crit]`: When a user clicks a project on the board or in the calendar, the system opens that project.
- **AC-842** `[crit]`: A card offers a user who may transition projects every transition [index.md §3](index.md#3-workflow-states) allows from its project's state.
- **AC-457** `[crit]`: When a user clicks a card's forward or backward button, the system asks for confirmation, naming the current and the target state.
- **AC-458** `[crit]`: When a user confirms a transition, the system stores the target state as the project's state.
- **AC-459** `[crit]`: If a transition request breaks the transition rule of [index.md §3](index.md#3-workflow-states), the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-953** `[crit]`: While a project is late ([index.md §3](index.md#3-workflow-states)), its card shows that it is and why.
- **AC-954** `[crit]`: While a column holds late projects, its header shows their number, whether the column is expanded or collapsed.
- **AC-455** `[crit]`: The calendar shows a project with a planned start and end as a bar spanning those dates.
- **AC-456** `[crit]`: The calendar shows a project with a planned start and no end as a one-day block on its start date.
- **AC-846** `[crit]`: The calendar shows each day under its weekday.
- **AC-924** `[crit]`: While projects in a state before Abnahme have no planned dates, the calendar shows their count.
- **AC-925** `[crit]`: When a user clicks the calendar's no-dates counter, the system shows the board with only the projects it counts ([AC-924](#151-workflow-board)).
- **AC-955** `[crit]`: The board shows how many of its projects are late and how many are unread for the user.
- **AC-956** `[crit]`: When a user clicks a counter of late or unread projects ([AC-955](#151-workflow-board)), the system shows on the board only the projects it counts, in expanded columns.
- **AC-964** `[crit]`: When a filter applies to the board, the system brings the first column with a match into view.
- **AC-957** `[crit]`: When a user returns to the board from a Project Detail Page they opened there, the board's filter still applies.
- **AC-963** `[crit]`: When a user opens a view other than the board or a Project Detail Page, the system removes the board's filter.
- **AC-958** `[crit]`: While the board is open and no project on it matches its filter, the system removes the filter.
- **AC-959** `[crit]`: When a user clicks `Filter aufheben` or the counter of the active filter, the system shows all projects on the board again.
- **AC-7** `[crit]`: When a user changes a planned date in the detail panel, the system stores it.
- **AC-845** `[crit]`: The system shows dates in the configured display format ([`[C]`](architecture.md#122-company-configurable-settings), default DD.MM.YYYY).

### 15.4 Authentication

What the login screen shows: [ui/index.md §8.1.1](ui/index.md#811-unauthenticated-state). Sessions: [data-model.md §5.4](data-model.md#54-session).

- **AC-573** `[crit]`: While a user is not signed in, the system shows only the login screen, or in its place what [AC-975](#154-authentication) demands.
- **AC-574** `[crit]`: If a request to read or change protected data carries no session, the system refuses it as an authentication error.
- **AC-25** `[crit]`: Unless [AC-877](#1515-navigation-and-interaction) or [AC-880](#1526-attachments) asks first or [AC-883](#154-authentication) keeps the app open, when a user clicks "Abmelden", the system signs them out and shows the login screen.
- **AC-26** `[crit]`: If a user presses the browser back button after signing out, the system shows no project data.
- **AC-27** `[crit]`: If an open app's session expires or is ended elsewhere, and its browser holds no other valid session, the system shows the login screen with an expiry message within one heartbeat interval **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)) plus 30 seconds.
- **AC-572** `[crit]`: If a request carries an expired session token, the system refuses it as an authentication error.
- **AC-28** `[crit]`: If a request carries a valid session token of a deactivated user, the system refuses it as an authentication error.
- **AC-395** `[crit]`: While a session is valid, reloading the app keeps the user signed in.
- **AC-975** `[crit]`: If, while the app loads, the server does not deliver the app's page or does not say whether the session is valid, the system says within 10 seconds of that request that the server cannot be reached, and opens the app once it does ([ui/index.md §8.1.3](ui/index.md#813-server-not-reachable)). For the page this holds only in a browser that has opened the app before and kept its data.
- **AC-39** `[crit]`: When a user signs in, the system issues a session that lasts until the next nightly session end **[C]** ([data-model.md §5.4](data-model.md#54-session)).
- **AC-396** `[crit]`: If a login attempt fails — unknown username, wrong password, or deactivated account — the system returns the same error.
- **AC-566** `[crit]`: When a user submits valid credentials, the system signs them in and shows the landing view of their role ([ui/index.md §8.7.1](ui/index.md#871-views)).
- **AC-547** `[crit]`: When a user submits their correct current password and a new one, the system stores the new password.
- **AC-793** `[crit]`: If the submitted current password is wrong and the new one is not the user's password, the system refuses the change as an authentication error ([api.md §14.4.1](api.md#1441-error-categories)) and keeps the password.
- **AC-794** `[crit]`: If the submitted current password is wrong but the submitted new password is already the user's, the system reports the change as done and changes nothing.
- **AC-549** `[crit]`: When a user changes their own password, the system ends that user's other sessions and keeps the current one.
- **AC-550** `[crit]`: If a password set on create, change or reset violates the password policy ([data-model.md §5.3](data-model.md#53-user-entity)), the system refuses it as a validation error and stores nothing.
- **AC-568** `[crit]`: The system applies a self-update only to the caller's own record and only to `themePreference` and `pushMuted`.
- **AC-569** `[crit]`: If the first-run bootstrap password violates the password policy, the system refuses to start ([ADR-0010](../adr/0010-first-run-admin-bootstrap.md)).
- **AC-551** `[crit]`: When a user signs out, the system ends that session only.
- **AC-885** `[crit]`: If an open app's session has ended and its browser holds another user's valid session, the system shows the app for that user, with nothing of the previous one, within one heartbeat interval **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)) plus 30 seconds.
- **AC-886** `[crit]`: When a sign-in replaces the session a browser holds, the system ends the replaced session.
- **AC-883** `[crit]`: Unless [AC-27](#154-authentication) shows the login screen or [AC-885](#154-authentication) the app for another user, if within 10 seconds the server neither confirms a sign-out nor answers that the session has already ended, the system keeps the app open and says that signing out failed ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)).
- **AC-772** `[crit]`: If a client address makes more sign-in attempts, or more password-change attempts, in one minute-long window than the rate limit **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)) allows, the system refuses that address's excess as rate limited ([api.md §14.4.1](api.md#1441-error-categories)).
- **AC-781** `[crit]`: The system issues each session a token of at least 128 bits from a cryptographically secure random source that carries no user data.
- **AC-838** `[crit]`: The system stores a session token only as a one-way hash, which it does not accept as a token ([ADR-0005](../adr/0005-session-management-httponly-cookies.md)).
- **AC-784** `[crit]`: When the system accepts or rejects a sign-in's credentials, it writes a line to the operational log naming the username and the client address.
- **AC-786** `[crit]`: When a user's password is changed or reset, the system writes a line to the operational log naming the user and, for a reset, who reset it.
- **AC-552** `[crit]`: The system delivers the session token only in a cookie that page scripts cannot read and the browser withholds from cross-site requests ([ADR-0005](../adr/0005-session-management-httponly-cookies.md)).

### 15.6 Deployment

- **AC-30** `[infra]`: The deployed system serves the application only over HTTPS ([ADR-0008](../adr/0008-vpn-first-network-access.md)).
- **AC-31** `[infra]`: The operator can deploy a CI-built image to the hosted environment over VPN ([ADR-0012](../adr/0012-manual-pull-based-deploy-over-wireguard.md)).
- **AC-775** `[crit]`: The deployed system marks the session cookie to be sent only over HTTPS ([ADR-0005](../adr/0005-session-management-httponly-cookies.md)).
- **AC-776** `[crit]`: The system tells the browser in every application response to reach the site, its subdomains included, only over HTTPS for the next 180 days.
- **AC-764** `[crit]`: If seeding is turned on while the system runs in production, the system changes no stored data: it neither wipes data nor loads the demo dataset ([ADR-0010](../adr/0010-first-run-admin-bootstrap.md)).
- **AC-771** `[infra]`: If an image of the version being deployed is unavailable, the deploy aborts and the previously running version keeps running.
- **AC-47** `[infra]`: The operator can redeploy an earlier commit while its image is retained ([ADR-0011 § Retention](../adr/0011-build-images-in-ci-distribute-via-ghcr.md)).
- **AC-48** `[infra]`: If the post-deploy health check fails (database, object storage, or HTTPS through the reverse proxy), the deploy aborts and reports the failure.
- **AC-49** `[infra]`: The application is reachable only over VPN ([ADR-0008](../adr/0008-vpn-first-network-access.md)).
- **AC-50** `[infra]`: Stored data — database and object storage — survives container restarts and redeploys.
- **AC-51** `[infra]`: Every deploy is pinned to one commit SHA, never a moving tag.
- **AC-769** `[crit]`: The system logs a failed request at error level if and only if it fails it as a server error ([api.md §14.4.1](api.md#1441-error-categories)).

### 15.11 Customer Management

- **AC-867** `[crit]`: When a user creates a customer, the system stores every value entered.
- **AC-539** `[crit]`: When a user has created a customer, the customer list shows it, unless the active search excludes it.
- **AC-868** `[crit]`: When a user saves the customer edit form, the system stores each value the user changed — an emptied phone, email, USt-IdNr. or notes as empty, an address with all three fields emptied as no address — and keeps every other value.
- **AC-520** `[crit]`: If a save would leave a customer without a name or with a blank one, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-538** `[crit]`: If a save would exceed a customer field limit ([§5.6](data-model.md#56-customer-entity)), the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-521** `[crit]`: If a save would store a customer address missing its street, zip or city, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-524** `[crit]`: When a user types in the customer list search, the system shows only customers whose name contains the text, ignoring letter case.
- **AC-872** `[crit]`: If loading the customer list fails, the system shows a German error message, not an empty list.
- **AC-869** `[crit]`: When a user clicks a column header of the customer list, the system sorts the list by that column.
- **AC-526** `[crit]`: When a user clicks a customer row, the system opens that customer's edit form.
- **AC-527** `[crit]`: While a user types a name in the customer create form, the system lists existing customers whose name contains the text, ignoring letter case.
- **AC-528** `[crit]`: Unless [AC-877](#1515-navigation-and-interaction) asks first, when a user picks a customer listed in the create form, the system closes the form and opens that customer's edit form.
- **AC-865** `[crit]`: When a user saves a new customer in the create form or the email intake review form and an existing customer has the same name, ignoring letter case and surrounding whitespace, the system creates the customer only after the user confirms.
- **AC-870** `[crit]`: The Create Project form offers every existing customer.
- **AC-891** `[crit]`: When a user types in the customer field of the Create Project form, the system offers only customers whose name contains the text, ignoring letter case.
- **AC-892** `[crit]`: If a user leaves the customer field of [AC-891](#1511-customer-management) without picking an offered customer, the system drops the typed text and keeps the customer picked before, or none.
- **AC-893** `[crit]`: The customer field of [AC-891](#1511-customer-management) shows each offered customer with its address, if it has one.
- **AC-530** `[crit]`: When a user deletes a customer with no active project and no issued or cancelled invoice, the system removes it.
- **AC-531** `[crit]`: When the system removes a customer ([AC-530](#1511-customer-management)), it permanently deletes the customer's archived projects with it, with their worker assignments, messages and draft invoices ([ADR-0017](../adr/0017-soft-delete-as-board-archive.md)); their attachments go per [AC-428](#1526-attachments).
- **AC-92** `[crit]`: If a customer has an active project, the system refuses deleting the customer as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-532** `[crit]`: If a customer without an active project has an issued or cancelled invoice on an archived project, the system refuses deleting the customer as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) with a message saying why and changes nothing ([ADR-0026](../adr/0026-invoices-immutability-and-zugferd.md)).
- **AC-534** `[crit]`: When a user starts deleting a customer with archived projects, the confirmation warns that they will be permanently deleted with it and names their count.
- **AC-871** `[crit]`: When a user starts deleting a customer, the confirmation names the customer.
- **AC-533** `[crit]`: If the archived-project count cannot be loaded when a user starts deleting a customer, the system shows the error and opens no confirmation.

### 15.12 Projects

Fields: [data-model.md §5.1](data-model.md#51-project-entity). What the screens show: [ui/management.md §8.8](ui/management.md#88-project-management-view), [ui/project-detail.md §8.15](ui/project-detail.md#815-project-detail-page). Who may do what: [api.md §14.3](api.md#143-authorization-rules).

- **AC-475** `[crit]`: When a user creates a project with a number, title and customer, the system stores it in the first workflow state.
- **AC-476** `[crit]`: If a user creates a project with a number another project already has, archived ones included, the system refuses it as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) with a message naming the number, and creates nothing.
- **AC-815** `[crit]`: When a user leaves the number field of the create form or of the email intake review form, the system shows whether another project, archived ones included, already uses the number the form would save.
- **AC-894** `[crit]`: Unless the user has already typed in its number field, when the create form opens or the email intake reaches its review form, the system fills in the next project number ([data-model.md §5.1](data-model.md#51-project-entity)).
- **AC-895** `[crit]`: If a save of the create form or of the email intake review form is refused because the number is taken ([AC-476](#1512-projects)), the form stays open with the message and its input, except that a number the user never typed in is replaced by the next project number.
- **AC-480** `[crit]`: When a user edits the title, a planned date, the estimated value or the notes on the Project Detail Page, the system stores the change.
- **AC-482** `[crit]`: If a date change would leave a planned end without a planned start, or before it, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-873** `[crit]`: When a user has changed both planned dates of a project and saves them, the system stores exactly the entered range, in whatever order the dates were entered.
- **AC-890** `[crit]`: If a project create names a customer that does not exist, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and creates nothing.
- **AC-926** `[crit]`: If a project edit names a customer, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-906** `[crit]`: To a user who may not edit a project's estimated value and notes, and to everyone on an archived project, the Project Detail Page shows them as plain text, the notes with their line breaks, and not as input fields.
- **AC-481** `[crit]`: When a user adds or removes an assigned worker on the Project Detail Page, the system stores the new assignment.
- **AC-812** `[crit]`: If a project create or edit would newly assign a user who is not an active worker, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-483** `[crit]`: When a user saves the Baustelle group with "Identisch mit Kundenadresse" on, the system stores no site address for the project.
- **AC-484** `[crit]`: When a user saves the Baustelle group with the toggle off, the system stores the entered street, zip and city as the project's site address.
- **AC-485** `[crit]`: If a save would store a site address missing its street, zip or city, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-816** `[crit]`: While the Baustelle toggle is on, the system keeps the address inputs read-only.
- **AC-510** `[crit]`: When a user edits a project's Baustelle, the toggle starts off, with the address filled in, exactly when the project has its own site address.
- **AC-488** `[crit]`: When a user switches the Baustelle toggle, the system changes nothing stored until the user saves.
- **AC-489** `[crit]`: While a project has its own site address, its Baustelle line shows it.
- **AC-490** `[crit]`: While a project has no site address and its customer has an address, the Baustelle line shows the customer's address followed by "(Kundenadresse)".
- **AC-283** `[crit]`: The Baustelle line carries exactly one map link, to the address it shows; with no address shown, it carries none.
- **AC-492** `[crit]`: While "Archivierte einblenden" is on, the project list also shows archived projects.
- **AC-817** `[crit]`: While "Archivierte einblenden" is on, the system marks each archived project in the project list as archived, and no active one.
- **AC-818** `[crit]`: When a user types in the project list search, the system shows only projects whose number, title or customer name contains the text.
- **AC-819** `[crit]`: When a user clicks a sortable column header of the project list, the system sorts the list by that column.
- **AC-495** `[crit]`: When a user selects workers or "Nicht zugewiesen" in the Mitarbeiter filter, the system shows only projects assigned to a selected worker, plus those without workers if "Nicht zugewiesen" is selected.
- **AC-496** `[crit]`: When a user clicks a project row in the project list, the system opens its Project Detail Page.
- **AC-497** `[crit]`: When a user archives a project, the system removes it from the board, the calendar and the default project list.
- **AC-498** `[crit]`: When a user restores an archived project, the system makes it active again, in the state it had.
- **AC-512** `[crit]`: If a user restores a project that is not archived, the system refuses it as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-826** `[crit]`: If a user changes an archived project — its fields, its state, its dates, its workers, its attachments, its messages or its invoices — or archives it again, the system refuses it as not found ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing. Not refused: restoring it ([AC-498](#1512-projects)), deleting it permanently ([AC-502](#1512-projects)), restoring from its Papierkorb ([AC-425](#1526-attachments)), correcting its drafts through a customer edit ([AC-543](#1530-invoices)), deleting its customer ([AC-531](#1511-customer-management)), and deleting a user it names ([AC-559](#1513-user-management), [AC-567](#1513-user-management)).
- **AC-814** `[crit]`: When a user clicks `Archivieren`, the system asks for confirmation naming the project and archives it only once confirmed.
- **AC-505** `[crit]`: When a user clicks `Endgültig löschen`, the system asks for confirmation naming the project and warning that its data is lost for good.
- **AC-502** `[crit]`: When a user permanently deletes an archived project, the system removes it with its worker assignments, messages and draft invoices; its attachments go per [AC-428](#1526-attachments).
- **AC-503** `[crit]`: If a user permanently deletes a project that is not archived, the system refuses it as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-504** `[crit]`: If an archived project has an issued or cancelled invoice, the system refuses its permanent deletion as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) with a message giving that reason, and changes nothing.
- **AC-509** `[crit]`: When a user who may read a project ([api.md §14.3](api.md#143-authorization-rules), [AC-767](#1521-role-scoping)) opens its Project Detail Page, the system shows it.
- **AC-820** `[crit]`: While a project is archived, the system shows on its Project Detail Page that it is archived.
- **AC-207** `[crit]`: While the detail panel is open, it offers `Öffnen`, which opens the project's Project Detail Page.

### 15.13 User Management

Fields and password policy: [data-model.md §5.3](data-model.md#53-user-entity). What the view shows: [ui/management.md §8.10](ui/management.md#810-user-management-view).

- **AC-63** `[crit]`: When an owner creates a user with username, display name, password and roles, the system stores the account and the user can log in with those credentials.
- **AC-66** `[crit]`: When an owner reactivates a deactivated user, the system marks the account active and the user can log in again.
- **AC-68** `[crit]`: If a user tries to deactivate their own account, the system refuses it and changes nothing.
- **AC-575** `[crit]`: If a user's edit of their own roles would leave them without `user:manage`, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-394** `[crit]`: The system never sends a password hash to a client, not in an export archive either ([data-model.md §5.8](data-model.md#58-export-archive)).
- **AC-553** `[crit]`: When an owner changes a user's display name, roles or email, the system stores them.
- **AC-555** `[crit]`: When an owner deactivates a user, the system marks the account inactive.
- **AC-570** `[crit]`: When an owner deactivates a user, the system ends all that user's sessions.
- **AC-813** `[crit]`: When an owner deactivates an assigned worker, the system keeps them assigned.
- **AC-556** `[crit]`: When an owner resets a user's password, the system stores the new password without asking for the current one.
- **AC-557** `[crit]`: When an owner resets a user's password, the system ends all that user's sessions.
- **AC-558** `[crit]`: If a user tries to delete their own account, the system refuses it and changes nothing.
- **AC-559** `[crit]`: When an owner deletes a user, the system removes the account with its sessions and worker assignments.
- **AC-874** `[crit]`: When an owner starts deleting a user assigned to projects, the confirmation warns that the assignments will be permanently deleted, names the number of projects, archived ones included, and says that deactivating keeps the assignments.
- **AC-567** `[crit]`: When an owner deletes a user, the system keeps the records that user created or last edited and clears those references, except on other user accounts ([data-model.md §6.6](data-model.md#66-referential-integrity)).
- **AC-560** `[crit]`: If an owner deletes a user whom an issued or cancelled invoice names as creator or last editor, the system refuses it with a message pointing to deactivation and changes nothing.
- **AC-561** `[crit]`: When an owner deletes a user whom only draft invoices name, the system deletes the user and clears those references on the drafts.
- **AC-563** `[crit]`: The user management view lists all users, including deactivated ones.
- **AC-854** `[crit]`: The user management view marks each deactivated user as deactivated, and no active one.
- **AC-564** `[crit]`: If an owner creates a user with a username already in use, the system refuses it and creates nothing.
- **AC-565** `[crit]`: If a user create or edit violates a blank, length or role-set constraint of [data-model.md §5.3](data-model.md#53-user-entity), the system refuses it as a validation error and changes nothing.

### 15.14 Data Exchange

Export of the whole deployment. Archive format: [data-model.md §5.8](data-model.md#58-export-archive); job states: [§5.18](data-model.md#518-data-exchange-job); screens: [ui/daten.md §8.11](ui/daten.md#811-daten-view).

- **AC-583** `[crit]`: When a user starts an export, the system builds an archive of the deployment in the format of [data-model.md §5.8](data-model.md#58-export-archive).
- **AC-907** `[crit]`: If an attachment's content cannot be read while an export is built, the system exports everything else and names the attachment as missing in the archive's overview and manifest ([data-model.md §5.8](data-model.md#58-export-archive)).
- **AC-908** `[crit]`: While the archive of a ready export lacks attachments ([AC-907](#1514-data-exchange)), the Daten view says so wherever it offers the download, naming each by file name and project.
- **AC-910** `[crit]`: If an attachment's content cannot be read while an export is built, the system writes a line to the operational log naming the attachment and the technical cause.
- **AC-912** `[crit]`: The archive's overview shows what users entered as plain text; none of it runs as code.
- **AC-586** `[crit]`: When an export is ready, the Daten view offers its archive for download.
- **AC-823** `[crit]`: When an export's archive has been deleted, the Daten view no longer offers its download.
- **AC-587** `[crit]`: When an export fails, the Daten view shows the failure reason.
- **AC-809** `[crit]`: If an export fails, its failure reason carries no stack trace, SQL text, database identifier or error detail, or server file path.
- **AC-810** `[crit]`: When an export fails, the system writes a line to the operational log naming the job and the technical cause.
- **AC-915** `[crit]`: If the server's disk lacks the free space an export needs, the export fails before it writes any part of an archive, and its failure reason names the missing space.
- **AC-588** `[crit]`: When the download of an export is interrupted, the system lets it resume where it stopped.
- **AC-589** `[crit]`: When the takeout staging TTL **[C]** has passed since an export ended, the system deletes its archive.
- **AC-590** `[crit]`: When an export starts, the system deletes the archives of earlier exports.
- **AC-331** `[crit]`: While an export is in progress, the system refuses to start another as a conflict ([api.md §14.4.1](api.md#1441-error-categories)); an ended one does not block a new start.
- **AC-602** `[crit]`: While an export is in progress, the Daten view shows its progress as it advances.
- **AC-600** `[crit]`: If the server restarts while an export is in progress, the system ends it as failed.
- **AC-332** `[crit]`: When an export ends, the system records exactly one audit entry for it.

### 15.15 Navigation and Interaction

- **AC-75** `[crit]`: The navigation shows a user exactly the views their roles may access ([ui/index.md §8.7.1](ui/index.md#871-views)).
- **AC-853** `[crit]`: When a user picks a view in the navigation, the system shows that view, at every viewport width.
- **AC-855** `[crit]`: The Meine Projekte view lists the worker's active projects under `Heute` (a planned date is today, or the planned span covers today), `Demnächst` (planned start after today) and `Weitere` (the rest).
- **AC-754** `[crit]`: Unless [AC-882](#1515-navigation-and-interaction) or [AC-902](#1535-project-messages) keeps the input, if a change the user made outside a dialog fails, the system shows the stored values, not the attempted ones.
- **AC-755** `[crit]`: If a user's sign-in or change fails, the system shows a German error message.
- **AC-951** `[crit]`: While the board, the calendar, Meine Projekte, an activity surface or the list of projects, customers, users or invoices in its own view waits for its first data, the system says that it is loading, and shows no count and no text for an empty list.
- **AC-821** `[crit]`: The system shows and reads a decimal number in an input field in German notation: a comma is the decimal separator; dots that group the whole part in threes are thousands separators (`12.500`); otherwise a single dot is the decimal separator (`12.50`, `0.125`). A trailing `€` is ignored. Any other text is not a number and is not stored.
- **AC-757** `[crit]`: While a change submitted from a form dialog other than Export ([ui/daten.md §8.11](ui/daten.md#811-daten-view)) is in flight, the dialog's fields and buttons cannot be used and the dialog cannot be closed, except by going back, switching the view or signing out ([AC-877](#1515-navigation-and-interaction)).
- **AC-856** `[crit]`: Unless [AC-757](#1515-navigation-and-interaction) keeps it open or [AC-877](#1515-navigation-and-interaction) asks first, when the user presses Escape, the system closes only the topmost open suggestion list, filter popover, dialog or side panel; when the user presses a close or cancel button, it closes only that button's dialog or side panel, with anything open on top of it. It stores no input that was not submitted, except in a field that saves when the user leaves it: pressing the button leaves it.
- **AC-857** `[crit]`: While a dialog is open, the user can reach all its content and every button, also on a phone screen in either orientation.
- **AC-858** `[crit]`: If the user clicks outside a dialog that takes input, the system keeps it open with its input.
- **AC-950** `[crit]`: When a user closes a form, dialog or side panel by clicking or tapping a button in it, also if it closes only once the server has answered, the system ignores a second click or tap within half a second of the first: it neither reaches what lies beneath nor answers a question that follows.
- **AC-877** `[crit]`: If pressing Escape, a close or cancel button, going back in the browser, switching the view, signing out or picking a listed customer in the create form would drop unsaved input of a form or dialog, the system asks first ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)) and drops the input only when the user confirms; otherwise the form, its input and the view stay. Input is unsaved while it differs from what the form opened with or last loaded; input being saved, only once the save has failed or has been running for 10 seconds; the name alone does not count when picking a customer.
- **AC-878** `[crit]`: When the user goes back in the browser, switches the view, signs out or presses the close button of the user panel while typing in a field that saves when the user leaves it, the system saves the input without asking; only if that save fails or has been running for 10 seconds, it asks first, as for a form ([AC-877](#1515-navigation-and-interaction)).
- **AC-879** `[crit]`: If the user reloads, closes or otherwise leaves the page while a form, dialog or field that saves when the user leaves it holds input that is not saved yet, or an upload to a project is running, the browser asks before it is lost; otherwise it does not ask.
- **AC-881** `[crit]`: If another user's change to a field that saves when the user leaves it arrives while the field holds changed text, the system keeps the text and shows the value now stored below it ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)) until the text is saved or equals that value.
- **AC-882** `[crit]`: Unless [AC-27](#154-authentication) shows the login screen or [AC-885](#154-authentication) the app for another user, if the input of a field that saves when the user leaves it is not a number where one is needed, or saving it fails, the system keeps it, marks it as not saved and offers to save it again. It counts as unsaved ([AC-877](#1515-navigation-and-interaction), [AC-879](#1515-navigation-and-interaction)) until it is saved or equals the stored value.

### 15.17 Data Integrity

- **AC-94** `[crit]`: If a user transitions a project whose state is no longer the one they loaded, the system refuses it as a conflict ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-375** `[crit]`: If a user saves a customer, saves, discards or issues an invoice draft, or saves the company profile, and another change was saved to it after they loaded it, the system refuses it as a conflict and changes nothing ([data-model.md §6.4](data-model.md#64-concurrency)).
- **AC-379** `[crit]`: If the save of a customer, invoice draft or company profile form is refused as in [AC-375](#1517-data-integrity), the form keeps each field the user changed, shows the current value in the others and, below a field another user changed too, the stored value ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)), and sends nothing until the user saves again.
- **AC-381** `[crit]`: If two saves, discards or issues of the same customer, invoice draft or company profile run at once from the same loaded state, the system applies exactly one and refuses the other, which changes nothing.
- **AC-763** `[crit]`: If a stale change is also refused because its target is archived ([AC-826](#1512-projects)) or frozen ([AC-709](#1530-invoices)), the system reports that refusal, not the stale one.
- **AC-770** `[crit]`: If another user changed a project after a user loaded it, the system applies the user's later edit of its title, site address, estimated value, notes, planned dates or assigned workers rather than refusing it as stale.
- **AC-96** `[crit]`: The system never holds a project whose status is not a workflow state.
- **AC-97** `[crit]`: The system never holds a project whose planned end precedes its planned start.
- **AC-99** `[crit]`: If a create, edit or delete of a customer or project fails part-way, the system changes nothing.
- **AC-811** `[crit]`: When a customer, project, project message, invoice draft or notification rule create, or the completion of an upload, is retried after its response was lost, the system stores the record once and reports it as created.
- **AC-127** `[crit]`: If a customer, project, project message, invoice draft or notification rule create carries the ID of an existing record that differs from what the create would store — values taken from another record aside — the system refuses it as an idempotency conflict and changes nothing.
- **AC-762** `[crit]`: If saving the Create Project ([ui/management.md §8.8.2](ui/management.md#882-create-project)), Create Customer ([§8.9.2](ui/management.md#892-create-customer)), new invoice draft ([ui/invoices.md §8.16.2](ui/invoices.md#8162-draft-form)) or new notification rule ([ui/management.md §8.14](ui/management.md#814-notification-rules-view)) form is refused as an idempotency conflict, the system closes the form and shows the current list — for a draft, the project's invoices.
- **AC-516** `[crit]`: If a request body carries a field the operation does not define, at any depth, the system refuses it as a validation error and changes nothing.

### 15.18 Email Data Intake

Screen: [ui/email-intake.md §8.12](ui/email-intake.md#812-email-data-intake). Who may extract: [api.md §14.3](api.md#143-authorization-rules).

- **AC-102** `[crit]`: If the email text is blank or longer than 50,000 characters, the system refuses the extraction as a validation error.
- **AC-737** `[crit]`: When the user extracts, the system sends the extraction service the pasted email text and no stored data ([ADR-0016](../adr/0016-llm-email-extraction-via-server-proxied-openrouter.md)).
- **AC-923** `[crit]`: When the user extracts, the system instructs the extraction service to use only providers that neither retain the email text nor train on it ([ADR-0016](../adr/0016-llm-email-extraction-via-server-proxied-openrouter.md)).
- **AC-732** `[crit]`: When an extraction succeeds, the system fills the review form's fields with what it found in the email and, except for the project number ([AC-894](#1512-projects)), leaves the rest empty.
- **AC-739** `[crit]`: When an extraction succeeds, the system stores nothing until the user saves the review form.
- **AC-738** `[crit]`: If email extraction is not configured, the system refuses email text within the [AC-102](#1518-email-data-intake) bounds as a server error that names no configuration.
- **AC-733** `[crit]`: If the extraction service fails or returns an unusable answer, the system refuses the extraction as a server error that names neither the service nor its answer.
- **AC-735** `[crit]`: When the user saves the review form, the system creates the customer unless an existing one is selected, then a project for that customer if a title is given.
- **AC-866** `[crit]`: If a user saves the review form with a title but no project number, or without a title but with an existing customer selected or a Baustelle, the system stores nothing, keeps the form open and says which of the two is missing.
- **AC-736** `[crit]`: If creating the project fails after the customer was created, the system keeps the customer and uses it when the user saves again.

### 15.19 Theming

The preference values: [data-model.md §5.3](data-model.md#53-user-entity). The selector: [ui/index.md §8.7.2](ui/index.md#872-user-menu).

- **AC-116** `[crit]`: When a user changes their own theme preference, the system stores it.
- **AC-118** `[crit]`: If a submitted theme preference is not one of its values, the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-848** `[crit]`: When a user selects a theme in the user menu, the system shows that theme.
- **AC-120** `[crit]`: When a user signs in or the app loads with a valid session, the system applies the user's stored theme preference, whatever this device applied before.

### 15.20 Branding

The values and the surfaces each one reaches: [architecture.md §12.2](architecture.md#122-company-configurable-settings).

- **AC-849** `[crit]`: The system can be installed as an app.
- **AC-850** `[crit]`: When an invoice is rendered while a usable logo is configured, the system draws the logo on it.
- **AC-747** `[crit]`: If the configured logo is unusable or cannot be decoded, the system renders the invoice without a logo.

### 15.21 Role Scoping

Who may do what: [api.md §14.3](api.md#143-authorization-rules). A worker, here, is a user whose only role is `worker`.

- **AC-576** `[crit]`: If a caller lacks what [api.md §14.3](api.md#143-authorization-rules) lists for an operation, the system refuses it as an authorization error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-852** `[crit]`: Where a view offers a control or panel, the system shows it to every user who may use it ([api.md §14.3](api.md#143-authorization-rules)).
- **AC-577** `[crit]`: The system lets a user holding any role but `worker` reach every project and every customer, whatever other roles they hold.
- **AC-580** `[crit]`: When a worker lists customers, the system returns only those referenced by a non-archived project the worker is assigned to.
- **AC-582** `[crit]`: If a worker reads a customer that no non-archived project assigned to them references, the system refuses it as an authorization error, not as not-found.
- **AC-767** `[crit]`: If a worker's request names a project they are not assigned to, or anything belonging to one, the system refuses it — a read of the project itself as an authorization error, not as not-found ([ADR-0019](../adr/0019-worker-data-scoping-repository-layer-predicate.md)).
- **AC-768** `[crit]`: When a worker lists anything, the system returns nothing belonging to a project they are not assigned to ([ADR-0019](../adr/0019-worker-data-scoping-repository-layer-predicate.md)).
- **AC-578** `[crit]`: When a worker reads a customer, the system reveals nothing about the customer's projects or invoices beyond the worker's assigned projects.
- **AC-542** `[crit]`: When a worker reads an archived project, the system shows its customer's name and none of the customer's other details: phone, email, USt-IdNr., notes, and the address unless the project has no site address ([AC-490](#1512-projects)). Other roles see them all.

### 15.22 Backup and Recovery

The database backup the [kickoff](../project/kickoff.md#done-when-final-product) requires; design in [ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md). A _backup_ is a database dump with its per-table manifest; a _drill_ restores the latest uploaded backup to prove it restores. Status record and mirror: [data-model.md §5.9](data-model.md#59-backup-status). Badge states: [ui/index.md §8.1.2](ui/index.md#812-authenticated-state).

- **AC-616** `[crit]`: While the system runs, it starts a backup at each scheduled backup time **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)), and a drill when that backup has ended, whatever its outcome.
- **AC-166** `[crit]`: When a backup's restored copy matches its source, the system uploads the backup and its manifest to the off-site store and records the run as succeeded at the run's time.
- **AC-165** `[crit]`: If a backup's restored copy differs from its source in any table, the system uploads nothing and records the run as failed, naming that table.
- **AC-344** `[crit]`: A backup and its manifest reflect one database state, so writes committed during the run do not fail its verification; a run that cannot read both from one state fails and uploads nothing ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#snapshot)).
- **AC-174** `[crit]`: Two backups of the same database state carry equal manifests.
- **AC-366** `[crit]`: If the database runs without page checksums, a backup run fails before producing a backup and names the missing checksums.
- **AC-913** `[crit]`: If the server's disk lacks the free space a backup or drill run needs, the run fails before it writes any copy of the database there, and the status record names the missing space.
- **AC-914** `[crit]`: When a backup or drill run ends, whatever its outcome, no copy of the database it made remains on the server; one left by an interrupted run is deleted when the backup service next starts.
- **AC-167** `[crit]`: The off-site store receives no backup or manifest readable without the operator's private identity ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)); a run that cannot encrypt fails and uploads nothing.
- **AC-345** `[crit]`: Every step of a backup or drill run is bounded in time; a step exceeding its bound fails the run, and the status record names the step and why — the container log does, when that step is the status write itself. The status-mirror write is the exception: exceeding its bound fails only that write ([AC-618](#1522-backup-and-recovery)).
- **AC-346** `[crit]`: If a tool a backup or drill run drives exits before taking all its input, the run fails with the reason recorded, and later scheduled runs still start.
- **AC-619** `[crit]`: When a drill runs with the operator's private identity loaded, the system restores the latest uploaded backup from the off-site store and records in the drill fields whether it matches its manifest.
- **AC-168** `[crit]`: While the operator's private identity is not loaded, a drill is skipped and leaves the status record unchanged; a skip is not a failure.
- **AC-370** `[crit]`: A backup run changes only the backup fields of the status record and a drill only the drill fields, plus `mirrorError` and `updatedAt`.
- **AC-617** `[crit]`: When a backup or drill run records its outcome, the system then rewrites the status mirror to match.
- **AC-618** `[crit]`: If writing the status mirror fails, the system records that failure in `mirrorError` and leaves the run's outcome and error field unchanged.
- **AC-622** `[crit]`: When writing the status mirror succeeds, the system clears `mirrorError`.
- **AC-620** `[crit]`: The status record carries no credential.
- **AC-614** `[crit]`: The system discloses the status record to no caller without `backup:read` ([api.md §14.3](api.md#143-authorization-rules)).
- **AC-974** `[crit]`: The system discloses to no caller what the error fields of the status record say ([data-model.md §5.9](data-model.md#59-backup-status)).
- **AC-612** `[crit]`: While a user holding `backup:read` is signed in, the system shows on every view the backup badge in the first state of the badge table ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)) whose condition holds.
- **AC-785** `[crit]`: The backup badge's icon tells the states apart by more than colour.
- **AC-615** `[crit]`: While a view with the backup badge is visible, the system refreshes the badge from the status record at least once a minute.
- **AC-173** `[infra]`: The off-site store keeps every backup for the retention window and protects it from deletion and overwrite for the lock window, and deletes it after the retention window ([ADR-0020 §Retention](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention)).
- **AC-175** `[infra]`: The operator's private identity never reaches the server's disk; a loaded identity is gone after a restart ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)).
- **AC-774** `[crit]`: If a production deployment lacks any value the backup needs ([architecture.md §12.6](architecture.md#126-feature-manifest-and-operator-confidence)), the system refuses to start.
- **AC-799** `[crit]`: If the backup's storage credential can destroy object versions, or the provider's answer doesn't prove it can't, the backup refuses to start ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)).
- **AC-800** `[crit]`: If the backup's bucket has no default Compliance lock of at least one day, the backup refuses to start ([ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md#retention)).
- **AC-368** `[infra]`: When the operator restores a backup, then before the system serves again, every attachment the restored backup has no row for, or holds as pending, is recovered where readable ([AC-441](#1526-attachments)), and no invoice number issued since the backup can be issued again ([data-model.md §6.13](data-model.md#613-gapless-sequence-allocation)); an unreadable attachment is recorded and does not block serving; attachments hidden since the backup and still restorable return to the Papierkorb ([AC-802](#1526-attachments)).

### 15.23 Audit Log

The record of changes to audited entities; design in [ADR-0021](../adr/0021-audit-log-and-notifications-single-write-path.md). What an entry holds: [data-model.md §5.10](data-model.md#510-audit-log-entity). Surfaces: the project activity feed ([ui/workflow-views.md §8.4.1](ui/workflow-views.md#841-activity-feed)), the Aktivität view ([ui/management.md §8.13](ui/management.md#813-audit-view)) and the activity dock ([§15.32](#1532-activity-dock)).

- **AC-623** `[crit]`: When a change to an audited entity takes effect, the system records exactly one audit entry for it, naming the entity and the action ([data-model.md §5.10](data-model.md#510-audit-log-entity)); a change that does not take effect records none.
- **AC-862** `[crit]`: The system records no audit entry for ([ADR-0021](../adr/0021-audit-log-and-notifications-single-write-path.md)): sign-ins and sessions; a user's own theme and push mute; unread marks; notification rules; `backup.failed` and `disk.threshold_reached` events; uploads that never complete; the entities removed with a purged project.
- **AC-624** `[crit]`: Each audit entry names who made the change: the signed-in user who made it, or the system with a non-empty reason for a change no user made directly — including the end of an export ([AC-332](#1514-data-exchange)).
- **AC-630** `[crit]`: When a change updates fields, its audit entry records each updated field's value before and after the change, except passwords and encryption keys ([AC-240](#1526-attachments)).
- **AC-188** `[crit]`: An audit entry keeps the entity label it was recorded with; a later rename, deletion or purge of the entity leaves it unchanged.
- **AC-642** `[crit]`: No caller can change or delete an audit entry, except that deleting a user removes the entry's link to that user ([AC-567](#1513-user-management)); entries leave only through retention ([AC-632](#1523-audit-log)).
- **AC-632** `[crit]`: When a retention run executes, the system removes every audit entry older than the retention window **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)) and records no audit entry for the removal.
- **AC-633** `[crit]`: When a retention run completes, the system writes one `audit-retention-cleanup` line to the operational log with the window applied and the number of entries removed.
- **AC-183** `[crit]`: If notifying about a recorded change fails, the change and its audit entry stay recorded, and the system writes an `audit-publisher-handler-error` line naming the entry to the operational log.
- **AC-625** `[crit]`: The system discloses every audit entry to an owner, and every entry except those of [AC-182](#1523-audit-log) to any other caller holding `audit:read`.
- **AC-182** `[crit]`: The system discloses an audit entry for a project purge, a user deletion or a change to a user's roles to no caller except an owner.
- **AC-631** `[crit]`: The project activity feed shows the audit entries of the project and of its worker assignments, attachments, messages and invoices.
- **AC-626** `[crit]`: Every activity surface lists audit entries newest first.
- **AC-628** `[crit]`: When a user chooses `Ältere anzeigen`, the system adds the next older entries below those shown.
- **AC-629** `[crit]`: When a user sets valid filters on the Aktivität view, the system shows only the entries matching all of them.
- **AC-186** `[crit]`: When a user chooses `Details anzeigen` on an entry of the project activity feed or the Aktivität view, the system shows its details ([data-model.md §5.10](data-model.md#510-audit-log-entity) `payload`) without internal IDs — for an update, each updated field's value before and after.
- **AC-641** `[crit]`: The Aktivität view and the activity dock show for each entry what was changed: the project it belongs to or, without one, the entity's type and recorded name ([data-model.md §5.10](data-model.md#510-audit-log-entity)); an entry about a project's assignment, attachment, message or invoice says so.
- **AC-863** `[crit]`: The activity dock, and the Aktivität view while `Alles anzeigen` is on, list every entry disclosed to the user ([AC-625](#1523-audit-log)).
- **AC-864** `[crit]`: If loading the entries of an activity surface fails, the system shows a German error message, not an empty list.

### 15.24 Notifications

Pushes to users' devices and unread marks on projects, by the notification rules; design in [ADR-0023](../adr/0023-notification-rules-db-stored-closed-event-catalog.md). Rules and event classes: [data-model.md §5.11](data-model.md#511-notification-rule). Who may manage rules: [api.md §14.3](api.md#143-authorization-rules). Screens: [ui/management.md §8.14](ui/management.md#814-notification-rules-view), the user menu ([ui/index.md §8.7.2](ui/index.md#872-user-menu)).

Rules and recipients:

- **AC-190** `[crit]`: If a rule save breaks a rule constraint ([data-model.md §5.11](data-model.md#511-notification-rule)), the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-643** `[crit]`: When the change a project event class names ([data-model.md §5.11](data-model.md#511-notification-rule)) takes effect, the system fires one event of that class.
- **AC-192** `[crit]`: The recipients of an event are the active users named by an enabled rule for its class — a rule whose `Ziel-Status`, if set, is the project's new status — each user once.
- **AC-644** `[crit]`: When a rule change takes effect, the system applies it to every event fired afterwards.
- **AC-203** `[crit]`: If a rule names a user who is deactivated or deleted, the system still pushes to the rule's other recipients and leaves the rule unchanged.

Pushes:

- **AC-645** `[crit]`: When an event fires, the system pushes it to every device its recipients registered, except where [AC-195](#1524-notifications) or [AC-321](#1524-notifications) rules it out.
- **AC-646** `[crit]`: Under standard circumstances — every push service answering — the system sends an event's pushes within 5 seconds of the event firing ([kickoff](../project/kickoff.md): delivered instantaneously).
- **AC-859** `[crit]`: If a device is offline when an event is pushed to it, the system keeps the push for it for 2 hours, then drops it.
- **AC-195** `[crit]`: While a user has push muted, the system pushes nothing to their devices; the devices stay registered, and the user stays a recipient ([AC-192](#1524-notifications)).
- **AC-321** `[crit]`: The system pushes no event to the user who caused it; that user stays a recipient ([AC-192](#1524-notifications)).
- **AC-647** `[crit]`: If pushing to one device fails, the system still pushes to the other devices.
- **AC-648** `[crit]`: A push's title is the label of its event class ([data-model.md §5.11](data-model.md#511-notification-rule)).
- **AC-649** `[crit]`: A push about a project event names the project as it was named when the event fired; for a status move it adds the new status, for an upload that a file was added, for a message that one was added, never its text.
- **AC-650** `[crit]`: A `backup.failed` push says what the backup badge says for its reason ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)).
- **AC-651** `[crit]`: A `disk.threshold_reached` push reads `Speicher zu N% belegt.`, N being the fill percentage, rounded.
- **AC-652** `[crit]`: When a user opens a push, the system opens the project's page for a project event, the Daten view for `disk.threshold_reached`, and the Kanban view for `backup.failed` ([ui/index.md §8.7.1](ui/index.md#871-views)).

Devices:

- **AC-201** `[crit]`: The system asks the browser for push permission only when the user activates `Push-Benachrichtigungen aktivieren`.
- **AC-674** `[crit]`: When a user activates `Push-Benachrichtigungen aktivieren` and the browser grants permission, the system registers the device for the user.
- **AC-675** `[crit]`: When a user activates `Gerät abmelden`, the system stops pushing to that device; the user's other devices stay registered.
- **AC-861** `[crit]`: The user menu offers `Gerät abmelden` while the device is registered for the user, and `Push-Benachrichtigungen aktivieren` while it is not and the browser neither lacks nor blocks push.
- **AC-654** `[crit]`: No caller can register or remove a device's registration on another user's behalf.
- **AC-655** `[crit]`: When a user signs out on a device, the system stops pushing to that device; if signing out fails, it keeps pushing.
- **AC-677** `[crit]`: When a user's session expires, their devices stay registered.
- **AC-676** `[crit]`: When a user changes their own password, the system removes the registrations of that user's other devices ([AC-549](#154-authentication)).
- **AC-678** `[crit]`: When an owner resets a user's password, the system removes the registrations of all that user's devices ([AC-557](#1513-user-management)).
- **AC-656** `[crit]`: A device receives the pushes of only the user who registered it last.
- **AC-679** `[crit]`: When a user signs in on a device that is not registered for them, the system stops pushing to the device.
- **AC-657** `[crit]`: When a user is deleted, the system removes their devices' registrations.
- **AC-658** `[crit]`: The `Stummschalten` toggle shows and sets the user's push mute ([AC-195](#1524-notifications)), the same on every device they sign in on.

Unread marks ([data-model.md §5.20](data-model.md#520-unread-mark)):

- **AC-927** `[crit]`: When an event of a project class fires ([data-model.md §5.11](data-model.md#511-notification-rule)), the system marks its project unread for each recipient ([AC-192](#1524-notifications)), users with push muted included, except the user who caused the event.
- **AC-960** `[crit]`: While a project is unread for the user, its card on the board and its row in Meine Projekte are marked.
- **AC-961** `[crit]`: While a column of the board holds projects unread for the user, its header shows their number, whether the column is expanded or collapsed.
- **AC-962** `[crit]`: If no unread project is known because the user's marks are not loaded or their last load failed, the board shows no number of unread projects ([AC-955](#151-workflow-board)) instead of a zero.
- **AC-929** `[crit]`: When a user views the Project Detail Page of a project that is unread for them, or it becomes unread while they view it, the system ends their mark on it. A page is viewed once it shows the project, in a hidden tab or window once the user returns to it.
- **AC-930** `[crit]`: If ending a mark fails, the project stays marked, without an error message.
- **AC-931** `[crit]`: No caller can read or end another user's marks.
- **AC-932** `[crit]`: If loading the user's marks fails, the system shows on the board and in Meine Projekte a German error message and `Erneut versuchen`, which reloads them; marks already loaded stay.

Screens:

- **AC-860** `[crit]`: The system shows a rule in the list and in the rule form as it is stored; when a user saves the form, it stores the rule as the form shows it, without a field the event class does not admit ([data-model.md §5.11](data-model.md#511-notification-rule)).
- **AC-660** `[crit]`: While `Alles anzeigen` is off, the Aktivität view lists only the entries whose events, under the rules and assignments as they are now, have the user among their recipients ([AC-192](#1524-notifications)).
- **AC-662** `[crit]`: If the Aktivität view has no entry to show while `Alles anzeigen` is off, the system says that it lists only the user's notifications and that `Alles anzeigen` shows the full history.

### 15.26 Attachments

Per-project file attachments. Fields and their constraints: [data-model.md §5.13](data-model.md#513-attachment). Who may do what: [api.md §14.3](api.md#143-authorization-rules). `[C]` values: [architecture.md §12.2](architecture.md#122-company-configurable-settings). Screens: [ui/project-detail.md §8.15](ui/project-detail.md#815-project-detail-page).

Upload:

- **AC-397** `[crit]`: When a user uploads a file to a project, the system records one attachment with its file name, type, size, label, uploader and upload time.
- **AC-398** `[crit]`: If an upload violates an attachment field constraint ([data-model.md §5.13](data-model.md#513-attachment)), the system rejects it as a validation error and records nothing.
- **AC-399** `[crit]`: If an upload's stored object differs from what the system issued or the client declared — storage key, size, content digest or object metadata — object storage rejects it.
- **AC-400** `[crit]`: The system persists each of an attachment's encryption keys only wrapped for the active binary recipient, never for a retired one ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-401** `[crit]`: Object storage receives attachment content only encrypted, each object with its own encryption key ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-402** `[crit]`: If, at completion, a declared object is missing from storage or differs from the size the system issued for it, the system rejects the completion as a conflict and the upload stays incomplete.
- **AC-798** `[crit]`: If permission to store an upload's content is requested for anything other than the user's own incomplete upload, a second time for it, or less than a minute before the orphan-reaper TTL **[C]**, the system rejects the request as not found and grants nothing ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-796** `[crit]`: If, at completion, a stored object does not carry its own wrapped encryption key, the system rejects the completion as a conflict and the upload stays incomplete ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-829** `[crit]`: When a user uploads a photo over the per-file size cap **[C]**, the system shrinks it to fit, its longest edge at least half the configured maximum **[C]**, or half its own if that is smaller.
- **AC-830** `[crit]`: When a user uploads a JPEG photo, the system keeps its EXIF metadata, GPS position included.
- **AC-918** `[crit]`: When a user uploads a video, the system shrinks it to at most the configured shorter edge **[C]**, aiming for at most the configured target bitrate **[C]**, keeping its proportions, orientation and sound, except as [AC-920](#1526-attachments).
- **AC-919** `[crit]`: When the system shrinks a video, it keeps the recording time and GPS position the video carries.
- **AC-920** `[crit]`: If shrinking a video fails or would lose its picture or sound, the system uploads the video as picked, unless [AC-831](#1526-attachments) refuses it.
- **AC-831** `[crit]`: If a file picked for upload is over the size cap **[C]** of its type — a photo or video after shrinking, a video also if it would be at the target bitrate ([AC-918](#1526-attachments)) — or of a type outside the whitelist ([data-model.md §5.13](data-model.md#513-attachment)), the system uploads nothing of it and shows a German message naming the file and the reason.
- **AC-408** `[crit]`: If an upload stays incomplete longer than the orphan-reaper TTL **[C]**, the system deletes it and its stored objects.
- **AC-832** `[crit]`: If an upload fails for a reason other than those of [AC-831](#1526-attachments), or breaks off ([AC-968](#1526-attachments)) three times in a row although the app can be reached, the system goes on with the user's other uploads and shows on every view a German error naming the file until the user dismisses it or starts the upload again; both work on every view, the latter without picking the file again.
- **AC-917** `[crit]`: If an upload's connection makes no progress for 30 seconds, the system treats it as lost ([AC-968](#1526-attachments)).
- **AC-968** `[crit]`: Unless it fails ([AC-832](#1526-attachments)), if an upload breaks off because the app or the object storage does not answer, the system says on every view that the connection is interrupted, keeps this and the user's waiting uploads, which still count as running, and continues them by itself once the app can be reached, however long that takes with the page open, storing no file twice.
- **AC-827** `[crit]`: While a user's uploads to a project are running, when the user switches to another view, the system continues them and asks nothing on their account.
- **AC-880** `[crit]`: If the user signs out while the open page is running an upload to a project, the system asks first ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)) and signs out only when the user confirms; otherwise the user stays signed in and the upload continues.
- **AC-916** `[crit]`: While a user's uploads to projects are running, the system shows on every view how many of them there are, how many have arrived, and how far they all are in percent, the shrinking of videos included.
- **AC-875** `[crit]`: When a user opens a project that offers them the upload, the system names each file they picked for it in the same browser that did not arrive, with the time it was picked — except files refused ([AC-831](#1526-attachments)) or dismissed ([AC-832](#1526-attachments)), and those whose upload an open page still runs or shows as failed.
- **AC-876** `[crit]`: The system keeps naming a file of [AC-875](#1526-attachments) until it arrives, the user picks a file of that name and size again, which removes all of them, or hides the notice, which removes all of that project.

Access and download:

- **AC-409** `[crit]`: The attachment lists show the project's complete, non-hidden attachments, newest first.
- **AC-808** `[crit]`: If loading the attachment lists fails, the system shows in their place a German error message and `Erneut versuchen`, which reloads them — not an empty list.
- **AC-411** `[crit]`: If a worker hides an attachment they did not upload, or after the self-delete grace window **[C]**, the system rejects it as an authorization error.
- **AC-413** `[crit]`: If a download requests an attachment that is incomplete or hidden, the system rejects it as not found.
- **AC-414** `[crit]`: If a bulk-download request includes an attachment that is incomplete, hidden or of another project, the system rejects the whole request as a validation error.
- **AC-415** `[crit]`: If a bulk-download request exceeds a bulk-download cap **[C]** — file count or summed size — the system rejects the whole request as a validation error.
- **AC-416** `[crit]`: When a user views or downloads an attachment, the system delivers its content as stored at upload, a download under its file name.
- **AC-921** `[crit]`: When a user opens a video in the gallery, the system plays its picture and sound.
- **AC-922** `[crit]`: If an opened video arrives but the browser cannot show its picture, the system says so and offers the download.
- **AC-418** `[crit]`: If stored content was altered, the system refuses to deliver it ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-804** `[crit]`: When a user downloads a project's attachments as ZIP — all, or a selection — the system delivers one archive of their content as stored at upload, whatever their number and summed size, except as [AC-801](#1526-attachments).
- **AC-805** `[crit]`: If a ZIP download holds files whose names differ at most in letter case, the archive keeps each file under a name distinct ignoring letter case.
- **AC-806** `[crit]`: If a ZIP download fails for a reason other than missing stored content ([AC-801](#1526-attachments)), the system ends it as a failed download, never as a complete archive, and shows a German error message.
- **AC-801** `[crit]`: If a ZIP download — a selection or all attachments — holds a file whose stored content is missing, the system delivers an archive of the remaining files, if any, and shows a German message naming each missing file.
- **AC-436** `[crit]`: If an attachment's content cannot be shown, or downloaded outside a ZIP, the system says which applies — it is missing, it cannot be decrypted, or loading failed for another reason — and keeps the attachment.

Papierkorb:

- **AC-419** `[crit]`: When a user hides an attachment, the system moves it to the project's Papierkorb and hides its stored objects ([ADR-0022](../adr/0022-binary-storage-b2-compliance-object-lock.md)).
- **AC-420** `[crit]`: If hiding the stored objects fails, the system leaves the attachment in place, records nothing and reports a server error.
- **AC-421** `[crit]`: The Papierkorb lists the project's hidden attachments, most recently hidden first.
- **AC-422** `[crit]`: When a user restores an attachment, the system makes it and its stored content available again, unchanged.
- **AC-423** `[crit]`: If restoring the stored content fails, the system leaves the attachment in the Papierkorb, records nothing and reports a server error.
- **AC-424** `[crit]`: If the hidden content is no longer recoverable from storage, the system rejects the restore as gone and changes nothing.
- **AC-425** `[crit]`: While a project is archived, the system still lists and restores its Papierkorb.
- **AC-426** `[crit]`: If an attachment stays hidden longer than the Papierkorb window `L` **[C]**, the system deletes it permanently.

Audit, project lifecycle, export:

- **AC-240** `[crit]`: The audit log never contains any of an attachment's wrapped encryption keys ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-428** `[crit]`: When a project is purged, the system deletes its attachments and hides their stored objects ([ADR-0022](../adr/0022-binary-storage-b2-compliance-object-lock.md)).
- **AC-429** `[crit]`: If hiding a stored object fails during a project purge, the system completes the purge anyway.
- **AC-430** `[crit]`: When a project is archived, its attachments stay unchanged.
- **AC-909** `[crit]`: An export includes every attachment that is complete and non-hidden when it starts, or names it as missing ([AC-907](#1514-data-exchange)), and no other.
- **AC-432** `[crit]`: The export preflight ([ui/daten.md §8.11.1](ui/daten.md#8111-export)) states that the Papierkorb is not exported.

Storage safety and recovery:

- **AC-236** `[crit]`: If the bucket is not exactly the [ADR-0022](../adr/0022-binary-storage-b2-compliance-object-lock.md) shape — versioning on; Compliance lock with default retention `R` ≥ 1 day **[C]**; exactly one lifecycle rule, bucket-wide, whose only action deletes hidden versions after `L` days **[C]**; `R ≤ L` — the system refuses to start.
- **AC-237** `[crit]`: If the storage credential can destroy object versions, or the provider's answer doesn't prove it can't, the system refuses to start ([ADR-0022](../adr/0022-binary-storage-b2-compliance-object-lock.md)).
- **AC-438** `[crit]`: If the binary keyring is absent, unreadable, malformed, or its identities don't match the configured recipients — the active one plus each listed retired one, none missing, none extra — the system refuses to start and logs which check failed ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-802** `[crit]`: When the system starts, before serving, it moves to the Papierkorb every complete, non-hidden attachment whose stored content is hidden and still restorable, as hidden since that content was hidden.
- **AC-803** `[crit]`: If the system cannot check or move the attachments of [AC-802](#1526-attachments) at start, the system refuses to start and logs why.
- **AC-797** `[crit]`: If the active binary recipient, or the backup public recipient when set, is not a post-quantum public key, the system refuses to start ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md), [ADR-0020](../adr/0020-layer-2-encrypted-r2-backups-with-operator-loaded-drills.md)).
- **AC-439** `[crit]`: Every object the system writes outside the deploy-probe namespace ([data-model.md §5.13](data-model.md#513-attachment)) decrypts with the binary keyring alone, without its database row ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-440** `[crit]`: Every rendered invoice PDF object names its invoice number, readable without the database ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-441** `[crit]`: When the operator runs the recovery tool with only the binary keyring, storage credentials and a cutoff time — no database — it writes the plaintext of every object version written since the cutoff outside the deploy-probe namespace, hidden versions and objects no attachment refers to included, and reads no older version.
- **AC-442** `[crit]`: When given an object key, the recovery tool processes only that key's versions, still bounded by the cutoff.
- **AC-443** `[crit]`: The recovery tool's index lists every version it processed with its object key, version id, write time and outcome, plus the invoice number when the object names one.
- **AC-444** `[crit]`: If a version does not decrypt and authenticate with the binary keyring alone, the recovery tool lists it as failed, writes no plaintext for it, continues, and exits non-zero.
- **AC-445** `[infra]`: The binary keyring is never persisted to disk on the VPS; it is loaded only into tmpfs ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-517** `[crit]`: After a key rotation, every attachment written under a listed retired key still opens and downloads, singly and in a ZIP selection, and is included in the full-account export; every invoice PDF written under one still downloads and is included in the invoice bulk export and the full-account export ([ADR-0024](../adr/0024-client-side-encryption-of-binary-attachments.md)).
- **AC-374** `[infra]`: The recovery tool runs with a dedicated read-only storage credential — list and read, no write or hide.

### 15.27 Configuration and Feature Manifest

Optional features and their configuration: [architecture.md §12.6](architecture.md#126-feature-manifest-and-operator-confidence).

- **AC-230** `[crit]`: When the system starts, it writes one `info` log line with `event = 'config-feature-manifest'` listing every optional feature with the state it runs in, `enabled` or `disabled`, and for a disabled one a `reason` naming a missing value.
- **AC-231** `[infra]`: If the configuration fails validation, the deploy exits non-zero before replacing any container and names every offending key.
- **AC-773** `[crit]`: If the takeout staging directory **[C]** of a production deployment is on a memory-backed filesystem, the system refuses to start.

### 15.28 Realtime Events

Live refresh, while a view's realtime event connection is up: AC-833, [AC-602](#1514-data-exchange), [AC-823](#1514-data-exchange). After a lost connection: AC-682, AC-969. Design: [ADR-0025](../adr/0025-realtime-ui-invalidation-via-sse.md).

- **AC-680** `[crit]`: Realtime events carry only the kind of data that changed, never the data itself ([ADR-0025](../adr/0025-realtime-ui-invalidation-via-sse.md)).
- **AC-833** `[crit]`: When a project — its customer and assigned workers included —, an attachment, a project message — its author's name included —, an unread mark, a storage total, an invoice or an audit entry is added, changed or removed, every open view that shows or would list it shows the change within 2 seconds, without a reload; a field with changed text as in [AC-881](#1515-navigation-and-interaction).
- **AC-952** `[crit]`: While newer requests for a list are still running, the system shows the newest list that has arrived for the current search, filters and order; it may skip one asked for before the user's own last change to it was confirmed.
- **AC-682** `[crit]`: While an open view's session is valid, if the view lost its realtime event connection, it shows current data within 30 seconds of the server being reachable again, without a reload.
- **AC-969** `[crit]`: If an open app loses the connection to the server, the system says so on every view within a minute, and since when, until the data is current again.
- **AC-275** `[crit]`: When a session ends ([data-model.md §5.4](data-model.md#54-session)), the system closes that session's realtime event connections within one heartbeat interval **[C]** ([architecture.md §12.2](architecture.md#122-company-configurable-settings)).

### 15.29 Storage Usage

Totals: [data-model.md §5.14](data-model.md#514-storage-usage). What the screens show: [ui/daten.md §8.11.3](ui/daten.md#8113-speichernutzung), [ui/index.md §8.1.2](ui/index.md#812-authenticated-state). Who may read them: [api.md §14.3](api.md#143-authorization-rules).

- **AC-447** `[crit]`: Each storage total equals, at every read, its [data-model.md §5.14](data-model.md#514-storage-usage) sum over the attachments of every project, archived ones included.

### 15.30 Invoices

Fields, the rendered document and the export archive: [data-model.md §5.15](data-model.md#515-invoice-entity). Numbering: [data-model.md §5.16](data-model.md#516-invoice-sequence-entity). Who may do what: [api.md §14.3](api.md#143-authorization-rules). Screens: [ui/invoices.md §8.16](ui/invoices.md#816-invoices-view), [ui/project-detail.md §8.15.11](ui/project-detail.md#81511-invoice). Design: [ADR-0026](../adr/0026-invoices-immutability-and-zugferd.md).

Drafts:

- **AC-683** `[crit]`: When a user creates an invoice draft for a project, the system stores it without a number or issue date, with the tax mode the user chose or, failing that, the company profile's default tax mode.
- **AC-933** `[crit]`: When a user creates an invoice draft, the system stores it as the type the user chose, final invoice or Abschlagsrechnung.
- **AC-523** `[crit]`: When a user creates an invoice draft, each recipient field the user did not set — name, address, USt-IdNr. — holds the project customer's current value.
- **AC-545** `[crit]`: If a user creates an invoice draft while a customer edit is uncommitted, each recipient field the user did not set holds the customer's committed value: the edited one if the edit commits, the prior one if it rolls back.
- **AC-684** `[crit]`: When a user saves an invoice draft, the system stores its recipient, lines, tax mode and performance date as entered.
- **AC-934** `[crit]`: When a user creates or saves a final invoice draft, it holds a deduction for each Abschlagsrechnung of its project ([data-model.md §5.15](data-model.md#515-invoice-entity)), with the received amount the user entered or, failing that, the default.
- **AC-685** `[crit]`: The system derives each line total and the totals of an invoice from its lines and tax mode, as [data-model.md §5.15](data-model.md#515-invoice-entity) defines.
- **AC-935** `[crit]`: While a final invoice has deductions, the system lowers the totals of [AC-685](#1530-invoices) by them, as [data-model.md §5.15](data-model.md#515-invoice-entity) defines.
- **AC-686** `[crit]`: If a draft save violates an invoice field constraint ([data-model.md §5.15](data-model.md#515-invoice-entity)), the system refuses it as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and changes nothing.
- **AC-822** `[crit]`: While a draft form's line holds a quantity or price that is not a number ([AC-821](#1515-navigation-and-interaction)), the form marks that field with a German message, shows no totals and does not save the draft. An empty price counts as 0.
- **AC-949** `[crit]`: When a user enters the quantity or price field of a draft form's line and types, the text replaces the field's content. A further click places the cursor, and marking a part replaces only that part.
- **AC-936** `[crit]`: While a received amount in a draft form is empty, not a number or outside its range, the form marks that field with a German message, shows no totals and does not save the draft.
- **AC-687** `[crit]`: When a user discards an invoice draft, the system deletes it.

Customer corrections:

- **AC-543** `[crit]`: When a customer edit changes `name`, `address` or `ustId`, each draft on the customer's projects, archived ones included, then holds the new value of each such field where it held the customer's previous value, and keeps every other value ([data-model.md §5.15](data-model.md#515-invoice-entity)).
- **AC-688** `[crit]`: If correcting a customer's drafts ([AC-543](#1530-invoices)) fails, the system refuses the customer edit and changes neither the customer nor its drafts.
- **AC-546** `[crit]`: The correction of [AC-543](#1530-invoices) serializes with saving, discarding and issuing the same draft ([data-model.md §6.4](data-model.md#64-concurrency)): a value saved before it that differs from the customer's previous one stays; a draft discarded or issued before it is untouched; saving, discarding or issuing the draft at its pre-correction version is refused as a conflict.

Issuance:

- **AC-689** `[crit]`: When a user issues a draft, the system gives it the next number of its issue year's invoice sequence ([data-model.md §5.16](data-model.md#516-invoice-sequence-entity)) and its issue date.
- **AC-690** `[crit]`: The system dates an invoice or Storno with the calendar date in Germany (Europe/Berlin) at its issuance; its number carries that date's year.
- **AC-691** `[crit]`: When a user issues a draft, the system freezes it as it holds it, with the company profile's values at that moment as issuer ([data-model.md §5.15](data-model.md#515-invoice-entity)).
- **AC-938** `[crit]`: When a user issues a final invoice draft, the system moves its project from `Rechnung fällig` to `Abgerechnet` as a forward transition.
- **AC-939** `[crit]`: When a user issues an Abschlagsrechnung draft, the system leaves its project's state unchanged.
- **AC-693** `[crit]`: When the system issues an invoice or a Storno, it stores its document, rendered as [data-model.md §5.15](data-model.md#515-invoice-entity) describes.
- **AC-694** `[crit]`: Within each year, the system numbers invoices, and separately Stornos, consecutively from 1, without a duplicate — concurrent issuances included — and without a gap except after a restore ([data-model.md §6.13](data-model.md#613-gapless-sequence-allocation)).
- **AC-695** `[crit]`: If an issuance or a cancellation fails at any step, the system changes nothing: no number is used, and the invoice and its project keep their states.
- **AC-965** `[crit]`: While object storage accepts connections but does not answer, the system fails each issuance and cancellation within 60 seconds ([AC-695](#1530-invoices)).
- **AC-966** `[crit]`: While issuances or cancellations wait for object storage that does not answer, the system answers requests that need no object storage.
- **AC-940** `[crit]`: If a user issues a final invoice draft whose project is not in `Rechnung fällig`, the system refuses it as a conflict and changes nothing.
- **AC-941** `[crit]`: If a user issues an Abschlagsrechnung draft whose project is not in `Beauftragt`, `Geplant`, `In Arbeit` or `Abnahme`, the system refuses it as a conflict and changes nothing.
- **AC-942** `[crit]`: If a user issues a final invoice draft whose deductions do not match its project's Abschlagsrechnungen — one is missing, or one was cancelled since the user was shown it —, the system refuses it as a conflict with a message saying so and changes nothing; an Abschlagsrechnung issued or cancelled at the same moment counts.
- **AC-943** `[crit]`: If a user issues a final invoice draft with a deduction other than 0 for an Abschlagsrechnung of another tax mode, the system refuses it as a validation error naming that Abschlagsrechnung and changes nothing.
- **AC-944** `[crit]`: If a user issues a final invoice draft whose gross total is below 0, the system refuses it as a validation error with a message saying so and changes nothing. A total of 0 is issued.
- **AC-697** `[crit]`: If a user issues a draft that lacks a field [data-model.md §5.15](data-model.md#515-invoice-entity) requires for issuance, or whose lines break a §5.15 line constraint, the system refuses it as a validation error and changes nothing.
- **AC-698** `[crit]`: If a user issues a draft while the company profile lacks a required field ([data-model.md §5.17](data-model.md#517-company-profile-entity)), the system refuses it as a validation error naming the missing fields and changes nothing.
- **AC-837** `[crit]`: If issuing is refused because the draft or the company profile lacks a required field, the system names the missing fields in German.
- **AC-948** `[crit]`: If a user clicks `Ausstellen` on a draft that lacks a field [data-model.md §5.15](data-model.md#515-invoice-entity) requires for issuance, the system asks for no confirmation and names the missing fields in German at that draft, in sight.
- **AC-728** `[crit]`: The `Ausstellen` and `Verwerfen` confirmations of a draft preview its recipient, lines, tax mode, performance date and totals.
- **AC-937** `[crit]`: The `Ausstellen` and `Verwerfen` confirmations of a draft name an Abschlagsrechnung as one and show a final invoice's deductions.
- **AC-729** `[crit]`: While a confirmation to issue or discard a draft is open, a live refresh changes neither the draft it previews nor the version it acts on ([AC-375](#1517-data-integrity)).
- **AC-700** `[crit]`: If a document's XML fails the EN 16931 schema, the system fails its issuance or cancellation.
- **AC-701** `[crit]`: For the supported cases ([ADR-0026 § Compliance boundary](../adr/0026-invoices-immutability-and-zugferd.md#compliance-boundary)), a document's XML passes the EN 16931 business rules.

Cancellation:

- **AC-702** `[crit]`: When a user cancels an issued invoice, the system marks it cancelled and issues a Storno for it, numbered from its issue year's Storno sequence ([data-model.md §5.16](data-model.md#516-invoice-sequence-entity)).
- **AC-703** `[crit]`: The system issues a Storno with its original's issuer, recipient, tax mode and performance date, its lines with negated unit prices and line totals, the exact negation of its totals, and the reason the user gave.
- **AC-945** `[crit]`: The system issues the Storno of a final invoice with its original's deductions, their net amounts negated.
- **AC-704** `[crit]`: When a user cancels an invoice, the system leaves its project's state unchanged.
- **AC-705** `[crit]`: If a user cancels a draft, a cancelled invoice or a Storno, the system refuses it as a conflict and changes nothing.
- **AC-946** `[crit]`: If a user cancels an Abschlagsrechnung that an issued final invoice deducts with an amount other than 0, the system refuses it as a conflict naming that final invoice and changes nothing; once that final invoice is cancelled, it is not refused.
- **AC-707** `[crit]`: If a user confirms a Storno without a reason, the system asks for one and cancels nothing.

Issued invoices:

- **AC-708** `[crit]`: The system never changes or deletes an issued or cancelled invoice, except marking an issued one cancelled ([ADR-0026](../adr/0026-invoices-immutability-and-zugferd.md)).
- **AC-709** `[crit]`: If a user edits, discards or issues an issued or cancelled invoice, the system refuses it as a validation error and changes nothing.
- **AC-710** `[crit]`: The system stores every invoice document — at issuance or at cancellation — under its own Compliance-mode Object Lock until its write time plus the invoice lock period **[C]**; a period of 0 writes no lock.
- **AC-364** `[crit]`: The system keeps invoice documents off the attachment surface: no attachment list, Papierkorb, download, ZIP or attachment change reaches one.
- **AC-711** `[crit]`: When a user downloads an issued or cancelled invoice or a Storno, the system delivers its document as stored, under the file name of [data-model.md §5.15](data-model.md#515-invoice-entity).

Lists and export:

- **AC-836** `[crit]`: The invoice list lets the user reach every invoice its filters match.
- **AC-967** `[crit]`: When invoices change while a user has the invoice list open, the system keeps the list at least as long as it was, as far as its filters match that many invoices, and the user's place in it.
- **AC-947** `[crit]`: The invoice list, a project's invoice block and the invoice viewer mark an Abschlagsrechnung, and its Storno, as an Abschlagsrechnung.
- **AC-834** `[crit]`: When a user types in the invoice list search, the system shows only invoices whose number or recipient name contains the text.
- **AC-715** `[crit]`: When a user picks a year or a status in the invoice list, the system shows only the invoices issued in that year, or in that status.
- **AC-835** `[crit]`: The invoice list's year filter offers every year an invoice was issued in.
- **AC-717** `[crit]`: When a user exports invoices, the system delivers one archive with the documents of the selected invoices — or, with none selected, of every issued or cancelled invoice the list filters match — and a manifest listing them ([data-model.md §5.15](data-model.md#515-invoice-entity)).
- **AC-718** `[crit]`: If an export's selection or filter matches more invoices than the export cap ([data-model.md §5.15](data-model.md#515-invoice-entity)), the system refuses it as a validation error and delivers nothing.
- **AC-730** `[crit]`: If an export cannot include every document it covers, the system delivers no archive and reports the failure.
- **AC-720** `[crit]`: While a user has a draft form or a Storno confirmation open, a live refresh keeps it open with its input.

### 15.31 Company Profile

Fields: [data-model.md §5.17](data-model.md#517-company-profile-entity). Who may edit: [api.md §14.3](api.md#143-authorization-rules). Screen: [ui/invoices.md §8.16.4](ui/invoices.md#8164-company-profile).

- **AC-721** `[crit]`: The system holds exactly one company profile.
- **AC-722** `[crit]`: When the owner saves the company profile, the system stores the entered values.
- **AC-723** `[crit]`: If a company profile save violates a field constraint ([data-model.md §5.17](data-model.md#517-company-profile-entity)) — an empty required field included — the system refuses it as a validation error naming the offending field, and changes nothing.

### 15.32 Activity Dock

The live audit feed in the app shell ([ui/index.md §8.1.2](ui/index.md#812-authenticated-state)).

- **AC-640** `[crit]`: When a user clicks the activity dock's header, or presses `Alt+A` (`Option+A` on macOS) while focus is not in an editable field, the system expands or collapses the dock.

### 15.33 Threshold Monitor

The periodic check that fires the two system events ([data-model.md §5.11](data-model.md#511-notification-rule)). A condition is the backup badge amber or red, with its reason, or storage over the warn band. Its `[C]` values: [architecture.md §12.2](architecture.md#122-company-configurable-settings) (threshold-monitor policy, storage capacity declaration).

- **AC-663** `[crit]`: When a monitor sweep **[C]** finds the backup badge ([AC-612](#1522-backup-and-recovery)) amber or red, the system fires `backup.failed` with the badge's reason, as [AC-665](#1533-threshold-monitor) allows.
- **AC-664** `[crit]`: If a sweep cannot read the backup status, the system fires no `backup.failed` and writes a `threshold_monitor_backup_status_unreachable` line to the operational log.
- **AC-665** `[crit]`: While a condition holds, the system fires its event again at most once per re-notify window **[C]**; a restart may add one more.
- **AC-666** `[crit]`: When a sweep finds the backup badge's reason changed, the system fires `backup.failed`, whatever the re-notify window.
- **AC-667** `[crit]`: When a sweep finds the stored total ([data-model.md §5.14](data-model.md#514-storage-usage)) at or above the warn band **[C]** of the declared capacity **[C]**, the system fires `disk.threshold_reached` with the fill percentage, as [AC-665](#1533-threshold-monitor) allows.
- **AC-668** `[crit]`: If the stored total falls below the warn band but not below the clear line **[C]**, the system treats the storage condition as still holding.
- **AC-669** `[crit]`: While no storage capacity is declared, the system fires no `disk.threshold_reached` and says so once in the operational log at startup.
- **AC-670** `[crit]`: The system refuses no upload for storage reaching the warn band ([kickoff](../project/kickoff.md): cleanup is up to the users).
- **AC-671** `[crit]`: If checking one condition fails, the system still checks the other in the same sweep.

### 15.34 Security Baseline

Cross-cutting security properties. Elsewhere: authentication ([AC-574](#154-authentication)), authorization ([AC-576](#1521-role-scoping)), undefined fields ([AC-516](#1517-data-integrity)), rate limits ([AC-772](#154-authentication)), HTTPS ([AC-775](#156-deployment), [AC-776](#156-deployment)), sessions and sign-in ([AC-552](#154-authentication), [AC-781](#154-authentication), [AC-784](#154-authentication), [AC-838](#154-authentication)), password changes ([AC-786](#154-authentication)), caller-owned records ([AC-654](#1524-notifications), [AC-931](#1524-notifications)).

- **AC-779** `[crit]`: The system stores a password only as a salted, deliberately slow hash ([ADR-0006](../adr/0006-password-policy-nist-blocklist.md)).
- **AC-780** `[crit]`: The system writes no submitted password to the operational log.
- **AC-782** `[crit]`: The system serves no response or file that carries a secret of an external service — an API key, a storage credential or a private key ([ADR-0016](../adr/0016-llm-email-extraction-via-server-proxied-openrouter.md)).
- **AC-783** `[crit]`: If a request fails, the system responds without a stack trace, SQL text, database identifier or error detail, or server file path.
- **AC-787** `[crit]`: If a request value contains SQL, the system treats it as plain text and executes none of it.
- **AC-789** `[crit]`: The system tells the browser and every cache on the way not to store any response that carries protected data.

### 15.35 Project Messages

Fields: [data-model.md §5.19](data-model.md#519-project-message). What the screen shows: [ui/project-detail.md §8.15.12](ui/project-detail.md#81512-messages). Who may read and write: [api.md §14.3](api.md#143-authorization-rules), [AC-767](#1521-role-scoping). On an archived project: [AC-826](#1512-projects). A lost response: [AC-811](#1517-data-integrity). Unsaved text: [AC-877](#1515-navigation-and-interaction), [AC-879](#1515-navigation-and-interaction). Live refresh: [AC-833](#1528-realtime-events).

- **AC-896** `[crit]`: When a user sends a message on a project, the system stores its text, line breaks included, under that user and the server's time.
- **AC-897** `[crit]`: If the text of a message breaks its constraint ([data-model.md §5.19](data-model.md#519-project-message)), the system refuses the message as a validation error ([api.md §14.4.1](api.md#1441-error-categories)) and stores nothing.
- **AC-898** `[crit]`: When a user opens the Project Detail Page of a project, archived or not, the system lists all its messages, oldest first, under their authors' current display names.
- **AC-899** `[crit]`: The Project Detail Page shows each message with its author — `Benutzer` once that user is deleted —, its time and its line breaks.
- **AC-900** `[crit]`: The Project Detail Page marks the user's own messages by more than colour.
- **AC-901** `[crit]`: While a project is archived, its Project Detail Page offers no message input; text not yet sent or saved on it is dropped, also where [AC-882](#1515-navigation-and-interaction) or [AC-902](#1535-project-messages) would keep it.
- **AC-902** `[crit]`: If sending a message fails, the system keeps the typed text in the input.
- **AC-903** `[crit]`: While a message is being sent, the system does not send it a second time.
- **AC-904** `[crit]`: If loading the messages fails, the system shows in their place a German error message and `Erneut versuchen`, which reloads them — not an empty list.
- **AC-905** `[crit]`: The system records no part of a message's text in the audit log.

### 15.36 Outside Alarm

The badge and the notifications end with the server. So the system sends signals to an alarm service outside, which raises the alarm when one stays out. Optional: [architecture.md §12.6](architecture.md#126-feature-manifest-and-operator-confidence). A signal carries its name, nothing else.

- **AC-970** `[crit]`: While the outside alarm runs, the system asks for its own health under its public name every 30 minutes and sends the signal `server` if the answer reports the database as working, whatever it reports about the object storage; otherwise it sends none.
- **AC-971** `[crit]`: When a backup succeeds, scheduled or started by hand, the system sends the signal `backup`; after a failed one it sends none.
- **AC-972** `[crit]`: If the alarm service cannot be reached or answers anything but that it took the signal, the system gives up within a minute and logs an error that names the signal and the answer, without the secret in the service's address; a backup keeps its outcome.
- **AC-973** `[infra]`: When no `server` signal has arrived for 2 hours, or no `backup` signal 4 hours after a backup was due — one due after 20:00 is not waited for —, the alarm service sends the person the company named a German text that says what to do.
