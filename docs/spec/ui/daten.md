# UI: Daten View

Section 8.11 of the [product spec](../index.md).

---

## 8.11 Daten View

Export and import of the whole deployment as one archive ([data-model.md §5.8](../data-model.md#58-export-archive)): the export is a copy to keep, the import moves the deployment to a new server. Neither is a backup ([§15.22](../verification.md#1522-backup-and-recovery)). Shown to `data:export` holders ([AC-75](../verification.md#1515-navigation-and-interaction)); the Import section needs `data:restore`. Behavior: [verification.md §15.14](../verification.md#1514-data-exchange).

### 8.11.1 Export

An Export section: `Eine Kopie zum Aufbewahren, lesbar ohne dieses Programm: das Archiv entpacken und „Übersicht.html“ öffnen.` and the `Export` action. It opens the Export dialog:

| Phase       | Shows                                                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start       | `Daten exportieren`; `Ohne Papierkorb, Aktivität und Benachrichtigungsregeln.`; `Das Archiv ist nicht verschlüsselt und enthält alle Kundendaten. Bitte sicher aufbewahren.`; below the mobile-warning breakpoint **[C]** `Für Desktop-Nutzung gedacht; Downloads können sehr groß sein.`; `Export starten`, `Abbrechen` |
| In progress | `Export läuft`; files and bytes done of total; the current file. No cancel                                                                                                                                                                                                                                               |
| Ready       | `Export bereit`; for an archive that lacks attachments, `In diesem Export fehlt 1 von 340 Dateien. Alles andere ist enthalten.` (`fehlen 2 von 340 Dateien`; if all are missing, `Die übrigen Daten sind enthalten.` instead) and the list of them, each with its project; `Herunterladen`                               |
| Failed      | The failure reason                                                                                                                                                                                                                                                                                                       |

The dialog is open while an export is in progress. Once it is closed, the Export section shows the latest export's download, with its missing files, or failure reason inline; once its archive is deleted ([AC-589](../verification.md#1514-data-exchange)), `Das Archiv ist nicht mehr verfügbar. Starten Sie einen neuen Export.` instead of the download. The download is named `projekt-manager-export-<YYYY-MM-DD>T<HH-mm-ss>.zip`.

### 8.11.2 Import

An Import section: `Für den Umzug auf einen neuen Server: ersetzt dort alle Daten durch ein Archiv. Zum Zurückholen einzelner Dateien das Archiv einfach öffnen.` and the `Import` action. It opens a file picker, then the Import dialog:

| Phase        | Shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirmation | `Daten importieren`; `Alle Daten auf diesem Server werden unwiderruflich gelöscht, auch Benutzer und Papierkorb, und durch das Archiv ersetzt.`; `Wurde hier seit dem Export eine Rechnung ausgestellt oder storniert, wird der Import abgelehnt.`; below the mobile-warning breakpoint **[C]** `Für Desktop-Nutzung gedacht; Importe können sehr groß sein.`; `Zur Bestätigung bitte „<phrase>" eingeben:` with an input; `Import starten`, `Abbrechen`; for a file whose size differs from the total size of an upload in progress, `Diese Datei gehört nicht zum laufenden Import.` and `Import starten` stays disabled |
| Upload       | `Hochladen …` while the open page uploads it, otherwise `Upload unterbrochen. Zum Fortsetzen das Archiv über „Import“ erneut wählen.`; bytes done of total                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Restore      | `Wiederherstellung läuft`; files done of total; the current file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Result       | `Import abgeschlossen`; `<n> Anhänge wiederhergestellt`; for an archive that names attachments as missing, `Im Archiv fehlen <m> Dateien.` (`fehlt 1 Datei`) and the list of them, each with its project; `Schließen`                                                                                                                                                                                                                                                                                                                                                                                                      |
| Failed       | The failure reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 8.11.3 Speichernutzung

A row at the top of the view, above Export and Import, shown to `data:export` holders only. It shows two storage totals ([data-model.md §5.14](../data-model.md#514-storage-usage)), both always on screen, with no tooltip:

| Total      | Label           |
| ---------- | --------------- |
| Visible    | `Sichtbar`      |
| Papierkorb | `Im Papierkorb` |

Byte counts here, in the footer and in the Export and Import progress use powers of 1024: B and KB as whole numbers, MB and GB with two decimals (`1,50 MB`).

Behavior: [verification.md §15.29](../verification.md#1529-storage-usage).
