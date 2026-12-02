# Hallenblick: Umsetzung des gewählten Entwurfs

Stand: 2. Dezember 2026. Ausgangsstand `13183ee` auf `dev`.

**Gewählter Entwurf:** „Parkrr Hallenblick", Version 4 (privates Artifact
`https://claude.ai/artifact/4ycB2ZasJh4rgC2EdGWpTj`, Label „Detailansichten
modernisiert"). Quellen des Entwurfs lagen im Sitzungs-Scratchpad
(`parkrr-entwurf/src/app.js`, `style.css`); sie sind synthetisch und nicht Teil des
Repositorys.

**Regel:** Der Entwurf bestimmt das Aussehen, die bestehenden Produktregeln die
Bedeutung. Keine neue Geldrechnung im Browser; Beträge kommen aus den bestehenden
Endpunkten. Fehlt ein Wert, wird er serverseitig mit Test ergänzt oder hier als
Blocker benannt. Lieferung: lokal auf `dev` committen, nicht pushen.

## Bestandsaufnahme (Entwurf → echte Stelle)

| Entwurf | Echte Stelle | Daten | Stand |
|---|---|---|---|
| Farbtoken für Diagramme und Statusbalken (`--c-rev`, `--c-prev`, `--c-fc`, `--sb-*`) | `style.css`, drei Theme-Blöcke | – | erledigt |
| Kennzahlen: eine Leitzahl mit Vergleich, zwei Nebenzahlen, Zählerzeile, Backup als Statuszeile | `routes.dashboard`, `kpis`-Fold | `/overview` (`accrued_this_year`, `payments_this_year`, `paid_total`, Zähler), `/backup/status` | erledigt |
| Umsatz als Monatssäulen mit Zeitklammern, laufender Monat Kupfer, Vorjahresmarken, Prognose aufgesetzt, Zusatzkosten als Streifen darunter, schwebender Wert | `revenue-chart.js`, Zusatzkosten-Karte | `/overview` (`revenue_by_month`, `charges_by_month`), `/overview/forecast` | erledigt |
| Status als Segmentbalken der aktiven Gefährte, abgeholt/storniert als Zähler-Links | Karte „Gefährte nach Status" | `status_counts` | erledigt |
| Top offene Salden mit Anteilsbalken | `owe-card` | `top_outstanding` | erledigt |
| Belegung als Zweiteiler platziert/ohne Platz | Belegungskarte | `/occupancy` | erledigt |
| Raster ab 1200 px: Heute neben der Geldkarte, Kennzahlen neben Belegung, Umsatz breit, Status neben Export | Dashboard-Layout | – | erledigt |
| „Als bezahlt markiert" zeigte die Summe aller Zahlungen unter der Beschriftung „kein Zahlungseingang" | `app.js` Kennzahlen, `stats.go` | neu `paid_flagged_active` | erledigt (`f61bc10`) |
| Person: Saldo als zusammengesetzter Balken (offene Rechnungen älteste zuerst, nicht verrechnet), Gleichung Miete + Zusatzkosten − Eingegangen = Saldo | `routes.person` | `/persons/:id/stats` (`balance`, `invoiced_open`), `/persons/:id/invoices` (`open_amount`) | erledigt |
| Person: Rechnungen nach Jahr gruppiert, abgeschlossene Jahre eingeklappt | `routes.person` Rechnungen | `/persons/:id/invoices` | erledigt |
| Gefährt: Kosten mit Leitzahl, Stammdaten als Streifen, Monatszeilen, Prognose/Szenario | `routes.vehicle` | neu `GET /api/vehicles/{id}/months` (`e521e9e`) | erledigt |
| Gefährt: Maße als Kennzahlenstreifen (eigene Messung, sonst Tarif-Standard „nicht gemessen“) | `routes.vehicle` | `length_m` … `weight_t`, Tarif-`default_*` | erledigt |
| Register + Dossier ab 1200 px für Personen, Gefährte, Rechnungen | Detailrouten, `mountRegister` | `state.persons` + `/persons/outstanding`, `/vehicles`, `/invoices` | erledigt |
| Tarife: Standardmaße in der Zeile | `routes.tariffs` | Tarif-`default_*` | erledigt; Zahl aktiver Gefährte je Tarif nicht umgesetzt (bräuchte die Gefährteliste auf der Tarifseite) |
| Übrige Seiten (Zusatzkosten, Rechnungsliste, Einstellungen, Steuer, Kalender …) | jeweilige Routen | – | nicht umgestaltet; sie tragen die gemeinsamen Token, Karten und Schalter weiter |
| Planer-Rahmen | `routes.hall` | – | ab 1200 px breit (1320 px statt 900 px); Werkzeuge und Planfläche unverändert |
| Standort als Grundriss in der Gefährtseite | `vehicleSpotMini` | `/halls/{id}/plan` | erledigt |
| Hallenminiaturen: je Halle in der Belegung, je Zeile im Register, im Standort-Knopf der Gefährtkarten | `planMini`, `occupancyData` | `/occupancy` liefert Umriss (`Wm`, `Hm`, `shape`, `floor`) und Plätze je Halle | erledigt |

## Bewusst anders als im Entwurf

- Navigation: die echte Leiste (Übersicht, Personen, Gefährte, Tarife,
  Stellplätze, dazu das Menü) entspricht bereits dem Entwurf; keine Änderung.
- Umsatzkarte: Die bestehende Vorgabe aus `dashboard-quiet-layout.spec.js` bleibt
  (Karte im Ruhezustand höchstens 380 px hoch bei 1440 px, Tabelle unter
  „Werte & Vergleich“). Deshalb sind die Säulen flacher als im Entwurf.
- Zeitklammern tragen den Monatsbereich („Jän.–Apr.“) statt „Saison 2025/26“: die
  echte App kennt keine Saison als Datum, und ganzjährige Betriebe sollen keine
  Klammern sehen. Klammern erscheinen nur bei einer Lücke von mindestens zwei Monaten.
- Belegung je Halle bleibt eine Zeile mit Balken und Weg in den Planer (bestehende
  Tests), jetzt mit der Hallenminiatur vorn statt einer eigenen Hallenkarte.
- Person: Rechnungen nach Rechnungsjahr statt nach Saison gruppiert (keine
  Saison als Datum im System). Die Gefährte bleiben volle Karten mit den
  Ein-Tipp-Schiebern, Bearbeiten und Löschen; der Entwurf zeigte kompakte Zeilen
  ohne diese Bedienung. Der Saldo-Balken erscheint nur, wenn die offenen
  Rechnungen den Saldo nicht übersteigen; sonst nennt ein Satz die nicht
  zugeordneten Zahlungen. „Zahlung erfassen“ steht zusätzlich in der Saldokarte.
- Gefährt: Monatszeilen ohne Rechnungsnummer je Monat. Echte Rechnungen fassen
  offene Posten zusammen und sind nicht eins zu eins einem Monat zugeordnet; die
  Zuordnung bleibt auf der Rechnungsseite. Kurz-weg-Pausen sind in den Beträgen
  enthalten, aber nicht als eigenes Segment gezeichnet (der Endpunkt liefert keine
  Pausentage je Monat). Die Zusatzkosten bleiben eine eigene Karte mit ihren
  Bearbeiten- und Löschen-Knöpfen; oben steht nur ihre Summe. Ältere Monate als die
  letzten sechs sind eingeklappt.
- Register: Die vollen Listen (`#/persons`, `#/vehicles`, `#/invoices`) bleiben
  mit allen Filtern, Sortierung, Mehrfachauswahl und „Kompakt“ unverändert. Das
  Register ist eine kompakte Liste mit Filterfeld neben der geöffneten Einzelansicht
  (ab 1200 px), im DOM nach dem Datensatz. Gefährt-Zeilen tragen die Miniatur ihrer
  Halle mit dem eigenen Platz; Personen- und Rechnungszeilen nicht.
- Planminiaturen kommen aus EINEM `/occupancy`-Abruf je Seitenaufbau (Umriss und
  Plätze aller Hallen, ohne Wände, Hintergrundbilder oder Planerdaten). In der
  vollen Gefährteliste ersetzt die Miniatur die Stecknadel im Standort-Knopf; die
  Karten bleiben Karten. Eine Halle, die nie im Planer offen war, zeigt keine
  Miniatur statt einer erfundenen Rechteckhalle.
- Register: Wer das Fenster von schmal auf breit zieht, sieht das Register erst
  nach dem nächsten Seitenwechsel (die Zeilen werden nur auf breiten Bildschirmen
  geladen).
- Jahresansicht als waagrechte Balken mit Werten daneben (wie im Entwurf); sie hat
  deshalb keinen schwebenden Wert.
- Alles, was der Entwurf nicht zeigte, bleibt erhalten: Pauschalen, Bearbeiten und
  Löschen, Self-Service-Link, Archiv-, Sortier- und Personenfilter, Lesekonto-
  Einschränkungen, Planungsjahr der Prognose, Deep Links `#/persons/:id` und
  `#/vehicles/:id`.
- Der Entwurfsbalken („Entwurf", „Zurücksetzen", „nur Entwurf") ist Prototyp-
  Simulation und entfällt.

## Prüfungen je Schritt

`go build`, `go vet`, `gofmt -l`, `go test -tags integration -p 1 ./...` (frische
Wegwerf-Datenbank), `node --test tests/geometry/*.test.js tests/frontend/*.test.js`,
`scripts/csp-inline-style-check.sh`, Playwright-Suite gegen eine Wegwerf-Instanz auf
127.0.0.1:18099 (Umgebung wie `.github/workflows/a11y.yml`).

## Ausgangsmessung (`13183ee`, vor jeder Änderung)

- `go build`, `go vet`, `gofmt -l`: sauber.
- `go test -tags integration -p 1 ./...` gegen frisches PostgreSQL 18: alle 11 Pakete grün.
- `node --test tests/geometry/*.test.js tests/frontend/*.test.js`: 95/95.
- `scripts/csp-inline-style-check.sh`: sauber.
- Playwright gegen Wegwerf-Instanz 127.0.0.1:18099: 374 bestanden, 1 übersprungen
  (`restore-live.spec.js`, braucht PostgreSQL-18-Clients auf dem Rechner).

## Endmessung (`3e92831`)

- `go build`, `go vet`, `gofmt -l`: sauber. `golangci-lint` lokal nicht aussagekräftig:
  die installierte Version liest die Exportdaten von Go 1.27 nicht (CI nutzt die
  gepinnte Version).
- `go test -tags integration -p 1 ./...` gegen frisches PostgreSQL 18: alle 11 Pakete grün
  (neu: `TestOverviewPaidFlaggedActiveCountsMarkersNotPayments`, vier
  `TestVehicleMonths*`).
- `node --test …`: 95/95. CSP-Wächter und Local-Artifact-Wächter: sauber.
- Playwright gegen Wegwerf-Instanz 127.0.0.1:18099, seriell: 387 Tests (+14 in
  `hallenblick.spec.js`), 386 bestanden im Lauf vor `3e92831`; im letzten Lauf 2
  Fehlschläge in `coderabbit-october.spec.js` („placement urgency“), 1 übersprungen
  (Restore wie im Ausgangsstand).
- Die Fehlschläge sind ein vorbestehendes Flackern der Planer-Tests „Gefährt mit
  Enter auswählen, dann `aria-pressed=true`“: auf `13183ee` 6 von 30 bzw. 5 von 110
  Wiederholungen rot, auf dem neuen Stand 4 von 30 bzw. 5 von 110. Nicht behoben
  (außerhalb dieses Umfangs).
