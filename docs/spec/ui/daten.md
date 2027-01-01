# UI: Daten View

Section 8.11 of the [product spec](../index.md).

---

## 8.11 Daten View

Export of the whole deployment as one archive ([data-model.md §5.8](../data-model.md#58-export-archive)): a copy to keep, not a backup ([§15.22](../verification.md#1522-backup-and-recovery)). Shown to `data:export` holders ([AC-75](../verification.md#1515-navigation-and-interaction)). Behavior: [verification.md §15.14](../verification.md#1514-data-exchange).

### 8.11.1 Export

An Export section: `Eine Kopie zum Aufbewahren, lesbar ohne dieses Programm: das Archiv entpacken und „Übersicht.html“ öffnen.` and the `Export` action. It opens the Export dialog:

| Phase       | Shows                                                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start       | `Daten exportieren`; `Ohne Papierkorb, Aktivität und Benachrichtigungsregeln.`; `Das Archiv ist nicht verschlüsselt und enthält alle Kundendaten. Bitte sicher aufbewahren.`; below the mobile-warning breakpoint **[C]** `Für Desktop-Nutzung gedacht; Downloads können sehr groß sein.`; `Export starten`, `Abbrechen` |
| In progress | `Export läuft`; files and bytes done of total; the current file. No cancel                                                                                                                                                                                                                                               |
| Ready       | `Export bereit`; for an archive that lacks attachments, `In diesem Export fehlt 1 von 340 Dateien. Alles andere ist enthalten.` (`fehlen 2 von 340 Dateien`; if all are missing, `Die übrigen Daten sind enthalten.` instead) and the list of them, each with its project; `Herunterladen`                               |
| Failed      | The failure reason                                                                                                                                                                                                                                                                                                       |

The dialog is open while an export is in progress, until the user closes it. While it is closed, the Export section shows the latest export inline:

- In progress: `Export läuft: 12 / 340 Dateien` and, instead of `Export`, `Fortschritt anzeigen`, which opens the dialog again.
- Ready: its download, with its missing files; once its archive is deleted ([AC-589](../verification.md#1514-data-exchange)), `Das Archiv ist nicht mehr verfügbar. Starten Sie einen neuen Export.` instead.
- Failed: the failure reason.

The download is named `projekt-manager-export-<YYYY-MM-DD>T<HH-mm-ss>.zip`.

### 8.11.3 Speichernutzung

A row at the top of the view, above Export, shown to `data:export` holders only. It shows two storage totals ([data-model.md §5.14](../data-model.md#514-storage-usage)), both always on screen, with no tooltip:

| Total      | Label           |
| ---------- | --------------- |
| Visible    | `Sichtbar`      |
| Papierkorb | `Im Papierkorb` |

Byte counts here, in the footer and in the Export progress use powers of 1024: B and KB as whole numbers, MB and GB with two decimals (`1,50 MB`).

Behavior: [verification.md §15.29](../verification.md#1529-storage-usage).
