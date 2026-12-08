# Mebis-Fortschritt (lokal)

Firefox-Erweiterung, die Lehrkräften den Bearbeitungsstand ihrer eigenen Kurse auf der ByCS-Lernplattform übersichtlich anzeigt. Alle Daten bleiben lokal im Browser.

## Inhalt dieses Repositorys
- `index.html` – Installationsseite für das Kollegium (GitHub Pages)
- `updates.json` – Update-Information für Firefox
- `mebis-fortschritt-X.Y.Z.xpi` – von Mozilla signierte Erweiterung
- `quelltext/` – Quellcode der aktuellen Version

## Neue Version veröffentlichen
1. Quell-ZIP auf addons.mozilla.org als neue Version hochladen („Auf eigene Faust“).
2. Signierte `.xpi` herunterladen, in `mebis-fortschritt-X.Y.Z.xpi` umbenennen und hier hochladen.
3. In `updates.json` Versionsnummer und Dateiname eintragen, in `index.html` den Link anpassen.
Firefox der Kolleginnen und Kollegen holt sich die neue Version innerhalb von etwa 24 Stunden.

## Chrome / Edge
`quelltext-chrome/` enthält die Chrome-Fassung (Manifest V3). Installation über `chrome://extensions` → Entwicklermodus → „Entpackte Erweiterung laden“. Automatische Updates sind in Chrome außerhalb des Chrome Web Store nicht möglich.
