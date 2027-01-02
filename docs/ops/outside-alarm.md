# Outside Alarm

The server is reachable through the VPN only, so nobody outside can check it. Instead it reports to [Healthchecks.io](https://healthchecks.io), and the service raises the alarm when a report stays out. A self-hosted instance works too. The health check stays on the host, so a broken VPN or DNS record goes unnoticed.

| Signal   | Sent                                                       |
| -------- | ---------------------------------------------------------- |
| `server` | while the app and its database answer under the public URL |
| `backup` | after each backup that succeeded                           |

How long a signal may stay out is set in [§2](#2-the-two-checks).

## 1. Account

The account belongs to the company: sign up with a company address; the service mails a login link. In the project's **Settings**, **Team Access** lets the operator in with an own login. Delete the example check.

The service gets no data of the app, but it holds the mail addresses, and the operator's name and phone number from §2. It is run from Latvia on servers in Germany, with backups at Amazon, signs no data processing agreement (AV-Vertrag) and sees itself as the controller ([FAQ](https://healthchecks.io/docs/faq/)).

**One project per server**, each with its own checks and ping key: staging, the real server, and a new one during a move. With a shared key, the signals of one server hide that the other is dead. Name each project after its server: the mail shows the name. Staging goes into an account of the operator's own, or its alarms reach the owner.

## 2. The two checks

**Add Check**, twice. The slug must be exactly this, the server sends to it.

|            | `server`                                | `backup`                                             |
| ---------- | --------------------------------------- | ---------------------------------------------------- |
| Name       | App nicht erreichbar – Operator anrufen | Sicherung fehlt – Operator heute Bescheid geben      |
| Slug       | `server`                                | `backup`                                             |
| Schedule   | Simple, period 30 minutes               | OnCalendar, the lines below, time zone Europe/Berlin |
| Grace time | 90 minutes (alarm = period + grace)     | 4 hours                                              |

The grace time of `server` is long on purpose: a deploy or a restart with its key raises no alarm.

The schedule of `backup` is that of the [backups](backup/overview.md#cadence), without 21:00, whose failure would mail at night:

```text
Mon..Fri 09,12,15,18:00
Sat,Sun 12:00
```

Within the grace time the next backup of a weekday makes up for a failed one; the app has reported that one already.

The name is an instruction because a push on a phone does not show the description; the mail does. **Add description** on the check's page, with your operator's name and phone number for ⟨…⟩.

`server`:

```text
Der Server meldet sich nicht mehr.
1. VPN einschalten und Projekt-Manager neu laden. Sind die Projekte zu sehen?
2. Nein: ⟨Name, Telefon⟩ anrufen und sagen: „Der Server meldet sich nicht.“
3. Ja: Es eilt nicht. Kommt bis zum Abend keine Mail mit „UP“, ⟨Name, Telefon⟩ Bescheid geben.

Meist wurde der Server neu gestartet und wartet auf seinen Schlüssel. Den lädt der Operator.
```

`backup`:

```text
Eine fällige Sicherung ist ausgeblieben. Die neuesten Einträge sind deshalb noch nicht gesichert.
1. Kam auch „App nicht erreichbar“ und noch kein „UP“ dazu? Dann nur den Schritten aus der anderen Mail folgen.
2. Sonst können alle normal weiterarbeiten. ⟨Name, Telefon⟩ heute noch Bescheid geben und sagen: „Die Sicherung fehlt.“
```

## 3. Who gets the alarm

The owner, and whoever the owner names. In the first project, **Integrations** lists the address of the account; a further project starts without any, and its alarms reach nobody. Add the others and, for a push, a phone app there. An added address gets nothing until its owner clicks the link the service mails. On each check's page, all must be **ON**.

An alarm is sent once. For the account's address, set **Account Settings** → **Email Reports** → **Ongoing reminders if any checks are down** to **Remind me daily**.

Tell them:

- The mail is English around our German text. `DOWN` starts its steps; `UP` with the same name means it is over.
- Never click **Unsubscribe** at its end: it switches the alarm off.

## 4. Connect the server

1. Project **Settings** → **API Access** → **Ping key** → **Create**, not one of the API keys beside it. It is a secret.
2. Add it to the secrets, `ALARM_PING_URL='https://hc-ping.com/<ping-key>'`, and redeploy: [manual-deploy.md § Rotate a secret](manual-deploy.md#rotate-a-secret).
3. `server` turns green with its next signal, `backup` after the next backup; [start one by hand](backup/troubleshooting.md#second-line-manual-one-shot-deep-dive) to see it now. A check that has never been green never raises an alarm.

Not green? [The logs](troubleshooting.md#finding-an-error-in-the-logs) of `backup` say why:

```bash
ssh hetzner /opt/projekt-manager/scripts/ops/logs.sh --source backup --since today
```

| Line                     | Meaning                                                                    |
| ------------------------ | -------------------------------------------------------------------------- |
| `alarm-disabled`         | The container has no `ALARM_PING_URL`. Listed with `--all` only            |
| `alarm-signal-failed`    | The service did not take it: `404` or `400` means a wrong ping key or slug |
| `server-signal-withheld` | The health check failed; the line says how                                 |

## 5. Test alarm

Setup is done when both checks are green **and** this alarm has arrived. Repeat it twice a year on the real server, and log in with the company's address then: after a year without a login, the service deletes the account.

1. Right after a [scheduled backup](backup/overview.md#cadence), on the VPS as `deploy`: `docker pause projekt-manager-backup-1`. Users notice nothing.
2. Once period and grace time of `server` have passed, the owner gets the alarm and goes through its steps.
3. `docker unpause projekt-manager-backup-1`. With the next signal `server` turns green again, and the mail with `UP` arrives.

## Planned work

If planned work takes the server down for longer than a deploy, stop it first, then press **Pause** on the pages of both checks. The next signal ends the pause; for `backup`, [start one by hand](backup/troubleshooting.md#second-line-manual-one-shot-deep-dive) afterwards.

## When an alarm comes

SSH to the VPS, then `docker ps -a --filter name=projekt-manager-`.

| Alarm    | What you find                                             | Next                                                                                                               |
| -------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `server` | SSH does not answer                                       | The provider's console: check the status, start or reset the server; then [binary-key/load.md](binary-key/load.md) |
| `server` | The server was restarted; the app waits for its key       | [binary-key/load.md](binary-key/load.md)                                                                           |
| `server` | `backup` is not running, so nobody reports; the app works | [backup/troubleshooting.md](backup/troubleshooting.md#first-line-diagnostics-5-minutes)                            |
| `server` | Everything runs                                           | The log lines of [§4](#4-connect-the-server); then [the logs](troubleshooting.md#finding-an-error-in-the-logs)     |
| `backup` | —                                                         | [backup/troubleshooting.md](backup/troubleshooting.md#first-line-diagnostics-5-minutes)                            |
