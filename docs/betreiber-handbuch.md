# Parkrr — Betreiber-Handbuch

Für die Person, die Parkrr BETREIBT: installiert, sichert, aktualisiert und im
Ernstfall wiederherstellt. Die Bedienung der Anwendung selbst erklärt sich in der
Oberfläche; dieses Handbuch behandelt alles außenherum.

Die README bleibt die Referenz für jede einzelne Umgebungsvariable — hier steht,
**wann man was tut und warum**.

---

## 1. Die täglichen fünf Minuten

Es gibt genau drei Stellen, die ein Betreiber regelmäßig ansieht:

1. **Dashboard → Backup-Kachel.** Grün = der letzte geplante Lauf war
   erfolgreich UND pünktlich (gemessen am eigenen Cron, nicht an einer fixen
   Frist). Rot heißt: der jüngste brauchbare Wiederherstellungspunkt altert.
2. **Dashboard → Kundenwünsche** (erscheint nur, wenn offen): Stammdaten-Wünsche
   übernehmen oder ablehnen, Abholtermine bestätigen.
3. **Audit-Log** (Admins): das Änderungsprotokoll. Der Knopf „E-Mail-Versand"
   daneben beantwortet „ist die Mahnung rausgegangen?", der „Revisionsexport"
   liefert das Protokoll als prüfbare Datei (SHA-256-Hashkette, siehe §6).

Wer `PARKRR_ALERT_EMAIL` gesetzt hat, bekommt Punkt 1 als Mail, wenn ein
geplantes Backup fehlschlägt — dann reicht der Blick in den Posteingang.

### Dashboard: Jahresauswahl und Umsatzprognose

Die Jahresauswahl enthält Jahre mit Mietzeiträumen, Pauschalen, Zusatzkosten oder
Zahlungen sowie immer das aktuelle Serverjahr. Die Pfeile überspringen echte
Datenlücken; die Jahreszahl ist auch direkt auswählbar. Eine kostenlose Buchung
ist ein Vorgang und verschwindet nicht wegen 0 € Umsatz. Mehrjährige Verträge
berücksichtigen alle betroffenen Jahre, auch bei archivierten Vorgängen. Das
Installationsdatum ist keine Grenze für nachgetragene historische Daten.

Das Umsatzdiagramm zeigt eine Säule je Monat; der laufende Monat ist kupfern.
Liegt zwischen zwei Zeiträumen mit Umsatz eine Lücke von mindestens zwei Monaten,
stehen die Zeiträume mit ihrer Summe in einer Klammer darüber („Jän.–Apr.“,
„Okt.–Dez. … bisher“). Die Zusatzkosten stehen als schmaler Streifen unter
derselben Monatsachse. Zeigen, Tippen oder die Pfeiltasten öffnen den Wert eines
Monats. Zwischen **Monate** und **Jahre** lässt sich wechseln; die Jahre stehen
als waagrechte Balken mit dem Betrag daneben.
**Prognose** ist zunächst ausgeschaltet. Erst eingeschaltet ergänzt sie
die bisher aufgelaufenen Mieterlöse um erwartete Restbeträge aus bestehenden
Vereinbarungen. Die Monatswerte und die Jahresdarstellung verwenden dieselben
Beträge. Das nächste Jahr ist nur innerhalb dieser Planung auswählbar; die
übrigen Dashboard-Kennzahlen bleiben beim ausgewählten tatsächlichen Datenjahr.

Cent-Rundungen werden je Vertrags- oder Kostenquelle über die Monatsgrenzen
fortgeschrieben. Dadurch bleibt die Jahressumme erhalten, ohne Rundungsreste
auf andere Verträge oder Monate zu verteilen. Tatsächliche Gutschriften behalten
ihren negativen Betrag; die Vorschau erzeugt keine künstlichen Gutschriften.

**mit Reservierungen** und **Vorjahr** sind daneben separat zuschaltbar; das
Vorjahr erscheint als kurze Marke je Monat. Annahmen, Hinweise und die
Wertetabelle stehen unter **Werte & Vergleich**. Reservierungen sind geplante
Mieterlöse, keine garantierten
Zahlungen. Die Vorschau verwendet Mietbeginn und Mietende; widersprüchliche
Reservierungsdaten werden als Prüfhinweis ausgewiesen. Verträge ohne Enddatum
werden nur für den gewählten Prognosezeitraum unverändert fortgeführt. Befristete
Verträge werden nicht automatisch verlängert. Bei Pauschalen wird die
zugeordnete Fahrzeugmiete nicht zusätzlich gezählt, auch nicht automatisch nach
Ablauf der Pauschale. Erfasste laufende Zusatzkosten und bereits datierte
Einmalposten fließen ein; das reine Strombedarf-Häkchen erzeugt keinen Preis.

Der Vorjahresvergleich ist eine getrennte Referenz, keine zusätzlich erwartete
Buchung. Er fehlt ausdrücklich, wenn kein Datenjahr vorhanden oder das
Vergleichsjahr noch nicht abgeschlossen ist. Historische Werte beruhen auf den
vorhandenen Vertragsdaten, nicht auf vollständig eingefrorenen damaligen
Vertragsständen. Testjahre eignen sich nicht als Nachweis einer Saisonalität.
Die bisherige einfache Jahreshochrechnung heißt **Lineare Hochrechnung**.

### Übersicht, Personen und Gefährte (Dezember 2026)

- **Übersicht:** Ab 1200 px Breite stehen „Heute“ und die Geldkarte („Offen
  gesamt“ mit den größten offenen Salden und ihrem Anteil als Balken)
  nebeneinander, darunter Kennzahlen und Belegung. Die Kennzahlen führen mit dem
  Umsatz und seinem Vorjahresvergleich; **Als bezahlt markiert** zählt die aktiven
  Gefährte mit gesetzter Bezahlt-Markierung (z. B. „4 von 10“). Das ist keine
  Geldsumme und kein Zahlungseingang; die erfassten Zahlungen stehen unter
  „Eingegangen“. Der Status zeigt den aktiven Bestand als einen Balken
  (reserviert, eingelagert); jeder Zähler öffnet die gefilterte Liste.
- **Person:** Die Saldokarte zeigt, woraus der offene Saldo besteht: offene
  Rechnungen, die älteste zuerst (überfällige schraffiert), und den noch nicht
  verrechneten Rest. Darunter steht die Gleichung Miete + Zusatzkosten −
  Eingegangen = Saldo. Rechnungen sind nach Jahr gruppiert; abgeschlossene Jahre
  sind eingeklappt.
- **Gefährt:** Die Karte „Kosten“ führt mit der aufgelaufenen Miete, daneben die
  Zusatzkosten. Darunter steht die Miete je Monat (abgeschlossene Monate,
  laufender Monat, Rest des Jahres als Prognose bzw. bei Reservierungen als
  Szenario). Die Monate ergeben zusammen genau „Aufgelaufen“. Die Maße stehen in
  einer eigenen Karte; ungemessene Gefährte zeigen die Standardmaße des Tarifs.
- **Register:** Ab 1200 px bleibt beim Öffnen einer Person, eines Gefährts oder
  einer Rechnung links eine kompakte Liste ihrer Art stehen, mit Filterfeld. Die
  vollständige Liste mit allen Filtern erreicht man über „Alle …“.
- **Hallenminiaturen:** Die Belegung zeigt je Halle ihren Grundriss mit den
  platzierten Gefährten (leere Plätze gestrichelt). Gefährt-Zeilen im Register und
  der Standort-Knopf der Gefährtkarten zeigen die Halle mit dem eigenen Platz
  hervorgehoben; die Gefährtseite zeigt ihn größer. Eine neue Halle beginnt als Rechteck
  von 14 × 9 m; Miniatur und Auslastung gelten dafür, bis der Grundriss gezeichnet
  ist. Auf
  „Stellplätze“ und auf der Seite eines Standorts steht jede Halle ebenso als
  Grundriss.
- **Tarife:** Jeder Tarif nennt neben seinen Standardmaßen, wie viele Gefährte
  gerade auf ihm stehen (reserviert und eingelagert, ohne Archiv).
- **Rechnungen und Zusatzkosten:** Über der Liste steht ihr Stand als ein Balken:
  bei Rechnungen überfällig, offen und bezahlt samt offenem Betrag (die Summe der
  offenen Restbeträge), bei Zusatzkosten offen und bezahlt als Anzahl. Der Balken
  zählt immer alle Einträge, auch wenn darunter gefiltert ist.
- **Steuerjahr:** Die drei Zahlen stehen als Rechnung da: Einnahmen −
  Werbungskosten (inkl. AfA) = Überschuss. Die Werte selbst sind unverändert.
- **Backup:** Letztes Backup, Größe, Archivprüfung und Schema-Stand stehen in
  einer Leiste; ein fehlgeschlagener letzter Lauf ist rot markiert und steht dort
  auch als „fehlgeschlagen“.
- **Kalender:** Ab 1200 px nutzt der Kalender die volle Breite.

**Keine Geldbewegung:** Die Prognose liest Daten, speichert keine Beträge und
ändert weder Preise, Zahlungen, offene Forderungen, Rechnungen noch Steuerwerte.
Sie prognostiziert Mieterlöse, nicht den Zeitpunkt tatsächlicher Zahlungseingänge.
Ein Rechnungsablauf ist dafür nicht erforderlich. Die Erweiterung benötigt keine
neue Datenbankmigration. Ein späteres Update muss trotzdem auf sonstige bereits
ausstehende Migrationen geprüft werden.

## 2. Backups: einrichten, prüfen, wiederherstellen

**Einrichten:** `PARKRR_BACKUP_KEY` setzen (mindestens 32 Zeichen, getrennt vom
Session-Secret aufbewahren!) und ein Ziel: `PARKRR_BACKUP_DIR` (gemountetes
Volume) und/oder `PARKRR_S3_*`. Zeitplan und Aufbewahrung stellt man danach in
der Oberfläche ein (Backup-Reiter): Cron je Ziel, „Behalten (Anzahl)" und seit
neuestem „Mindestens aufbewahren (Tage)" — Letzteres ist ein Boden, der
verhindert, dass sieben Läufe an einem Nachmittag die Historie auf Stunden
eindampfen.

**Der Schlüssel ist das Backup.** Ohne `PARKRR_BACKUP_KEY` ist jedes Archiv
wertlos verschlüsselter Datenmüll. Den Schlüssel NICHT nur auf dem Server
ablegen, der gesichert wird.

**Prüfen:** jedes Volume-Backup wird nach dem Schreiben automatisch rückgelesen
und probeentpackt (pg_restore --list); nur geprüfte Archive verdrängen alte.
Trotzdem gilt: einmal im Quartal eine echte Wiederherstellung in eine
Wegwerf-Datenbank fahren — ein Backup, das nie restauriert wurde, ist eine
Hoffnung, kein Backup.

**Wiederherstellen im Browser (optional):** Mit
`PARKRR_BROWSER_RESTORE=true` erscheint im Backup-Reiter der Restore-Bereich.
Die Sicherung zuerst validieren und anschließend die angezeigte, an ihre
SHA-256-Prüfsumme gebundene Bestätigung eingeben. Die Anmeldung des Admins darf
dabei höchstens zehn Minuten alt sein. Parkrr schließt neue Anfragen, wartet auf
laufende Anfragen und Hintergrundjobs, hält alle Replikate über eine gemeinsame
Datenbank-Lease an und stellt atomar wieder her. Danach laufen Migrationen und
Konsistenzprüfungen; sämtliche Sitzungen werden widerrufen.

Währenddessen bleibt `/healthz` erreichbar, `/readyz` liefert 503 und der Browser
zeigt den dauerhaften Restore-Status. Bei einem Prozessabbruch wiederholt keine
andere Instanz blind den destruktiven Schritt: sie übernimmt nur die idempotente
Reparatur und Prüfung. Ein abgebrochener Vorgang endet deshalb sichtbar als
fehlgeschlagen und verlangt eine Kontrolle des Datenstands.

Der Browser nimmt Archive bis 1 GiB an. Der Archivschlüssel wird nur im Speicher
der koordinierenden Instanz gehalten und nie in der Datenbank gespeichert. Die
Funktion ist standardmäßig aus; beim bloßen Update wird sie nicht aktiviert.
Bei mehreren App-Replikaten muss die Variable auf allen Replikaten denselben Wert
haben; eine nicht aktivierte Replik hält den exklusiven Restore sonst sicher an.

**CLI-Fallback / bewusst offline:**

```bash
# Zuerst ALLE Parkrr-App-Instanzen stoppen. Der Befehl verweigert den Restore,
# solange auch nur eine Instanz ihre Datenbank-Lease hält.

# Aus einer Archivdatei (destruktiv — überschreibt die Datenbank, atomar).
# Genau eine Datei; bei unbekannten Zusätzen bricht der Befehl vorher ab.
parkrr restore /backups/parkrr-2026-09-07-030000.dump.enc

# Aus S3: Archiv im Backup-Reiter herunterladen, dann ebenfalls offline mit
# `parkrr restore <datei>` einspielen.
```

Danach Parkrr wieder starten. Fehlende Migrationen werden vom Restore-Befehl
eingespielt; alle Sitzungen werden verworfen, daher melden sich alle Benutzer neu
an. Neue Sicherungen verwenden ein stückweise authentifiziertes Format und bleiben
dadurch auch bei großen Datenbanken speicherbegrenzt; ältere Sicherungen bleiben
lesbar.

## 3. Updates einspielen

Der Weg ist: `dev` → Pull Request → `main` → Deploy (main ist Produktion).

1. Vor dem Update auf die Backup-Kachel sehen: Grün? Wenn nicht: erst Backup.
2. Neues Image ziehen, Container neu erstellen. Migrationen laufen beim Start
   automatisch und sind per Checksumme gegen nachträgliche Veränderung gesichert
   — eine veränderte, bereits angewandte Migration stoppt den Start absichtlich.
   Bei mehreren App-Replikaten zuerst alle mit der bisherigen Version beenden, dann
   die neuen starten: Was eine ältere Version speichert, prüft sie nach ihren Regeln,
   nicht nach den neuen.
3. Die Anwendung meldet neuen Code den offenen Browsern selbst („Neue Version
   verfügbar“). Danach alle Parkrr-Tabs schließen und Parkrr neu öffnen.

Rollback: voriges Image-Tag deployen, bei mehreren App-Replikaten ebenso nie zwei
Versionen nebeneinander. Migrationen sind vorwärtsgerichtet — wenn
eine neue Version Migrationen mitbrachte, ist der saubere Rückweg die
Wiederherstellung des Backups von vor dem Update (deshalb Schritt 1).
In jedem Fall danach wie nach einem Update in allen Browsern sämtliche Parkrr-Tabs
schließen und Parkrr neu öffnen; neu laden genügt hier nicht. Die Knöpfe „… rückgängig“
der Hallenansicht gibt es für frühere Schritte dann nicht mehr; von Hand lassen sich
die Gefährte weiter umstellen.
Steht auf einer Seite „Abmeldung nicht bestätigt“, dort vor dem Schließen „Abmeldung
erneut versuchen“ drücken, bis der Hinweis verschwindet. Gelingt das nicht, den Tab
trotzdem schließen: Dieser Browser ist dann noch angemeldet, und nach dem nächsten Öffnen
beendet das übliche „Abmelden“ die Sitzung. Von einem anderen Gerät aus geht es in den
Einstellungen unter „Aktive Sitzungen“. Würde ein solcher Tab nur neu geladen, holte eine
ältere Version die Abmeldung nach, ohne zu prüfen, wessen Sitzung der Browser gerade hat,
und könnte so eine andere beenden als die gemeinte.
Nennt nach dem Abmelden der Streifen am unteren Rand ein Konto, dessen Abmeldung nicht
bestätigt ist, in den Einstellungen dieses Kontos unter „Aktive Sitzungen“ nachsehen, ob
die Sitzung noch besteht: Eine ältere Version sagt der Seite nicht, ob sie sie beendet hat.
Backup-Ordner beim Rollback: Liegt dort ein Archiv `….unverified.dump.enc.part` (fertig
geschrieben, aber nicht bestätigt), kopieren Sie es vorher an einen anderen Ort, wenn Sie
es behalten wollen. Ältere Versionen löschen es beim nächsten Backup, je nach Version noch
bevor das neue geschrieben ist. Prüfen Sie nach dem Rollback, ob genug Platz frei ist und
das nächste Backup gelingt.

Baupläne beim Rollback: Ältere Versionen liefern den Bauplan einer Halle an jedes
angemeldete Konto aus, auch an Hallendienst und Buchhaltung, nicht nur an
Administrator und Bearbeiter. Soll ihn sonst niemand sehen, vor dem Rückweg in jeder
betroffenen Halle den Bauplan im Grundriss-Editor entfernen und „Übernehmen“. Oder
Parkrr stoppen, das Backup von vor dem Update wiederherstellen und die ältere Version
erst danach starten; dabei geht verloren, was seit dem Update eingetragen wurde.
Baupläne, die schon in diesem Backup sind, sehen dort wieder alle, wie vor dem Update.
Im Voraus bezahlte Perioden beim Rollback: Eine Version von vor dem 26. Dezember 2026
bucht sie nicht nach. Wird mit ihr ein neueres Backup wiederhergestellt, bucht sie
solche Perioden, wenn sie inzwischen vorbei sind, mit dem Tag der Wiederherstellung
statt mit dem Tag der Markierung. Deshalb die aktuelle Version vor dem Backup noch laufen
lassen, bis sie gebucht hat (beim Start, danach stündlich), oder die Zahlungen nachher
prüfen. Eine spätere neue Version ändert das Datum einer gebuchten Zahlung nicht mehr.
Eine Version, deren Steuerseite solche Perioden noch nicht nennt, schließt ein Jahr auch
dann ab, wenn ihm eine solche Zahlung noch fehlt. Und sie schützt die Markierung „bezahlt“
nicht: Wird diese vor der Buchung zurückgenommen oder mit ihrer Position oder Person
gelöscht, wird die Zahlung nie gebucht. Vor dem Rückweg auf eine solche Version deshalb
warten, bis die Steuerseite weder im laufenden noch in einem früheren Jahr eine nicht
gebuchte Periode nennt; fehlt sie einem abgeschlossenen Jahr, dieses dafür entsperren und
danach wieder abschließen. Meldet die Seite, dass sich das nicht prüfen ließ, ist nichts
bestätigt: neu laden, bis sie es wieder prüfen kann. Schon vor dieser Prüfung darf niemand
mehr Zahlungen erfassen oder Perioden markieren, bis alle Instanzen der neueren Version
beendet sind: Sonst käme danach unbemerkt noch eine hinzu. Lässt sich das Ende einer
laufenden Periode nicht abwarten, in der älteren Version das Jahr offen lassen und
Markierung, Position und Person nicht ändern, bis die Zahlung gebucht ist.

## 4. Die Schalter, die Verhalten ändern (alle Default AUS)

| Schalter | Wirkung, wenn eingeschaltet |
|---|---|
| `PARKRR_REQUIRE_2FA` | Konten ohne TOTP/Passkey erreichen nur noch die 2FA-/Passkey-Einrichtung. Vorher prüfen: haben alle Admins einen zweiten Faktor? |
| `PARKRR_PASSKEY_ONLY` | Passwort-Login abgeschaltet. Verlangt WebAuthn (`PARKRR_WEBAUTHN_RP_ID`) — und mindestens ein Konto MIT registriertem Passkey, sonst sperrt man sich aus. Reihenfolge: Passkeys einrichten → testen → Schalter setzen. |
| `PARKRR_AUTO_INVOICE_CRON` | Automatischer Rechnungslauf (z. B. `0 6 1 * *`). Nutzt denselben Pfad wie der „+ Rechnung"-Knopf; abgerechnete Perioden werden nie doppelt fakturiert. Vorher die Verkäufer-Pflichtangaben (Abrechnung → Einstellungen) vollständig ausfüllen, sonst bricht der Lauf mit klarer Meldung ab. |
| `PARKRR_TIMEZONE` | Geschäftszeitzone (z. B. `Europe/Vienna`). Wichtig, wenn der Container in UTC läuft: zwischen 00:00 und 02:00 Wiener Zeit ist in UTC noch gestern — Zahlungen bekämen das Datum von gestern. |
| `PARKRR_ALERT_EMAIL` | Betriebsalarme (fehlgeschlagene Backups) per Mail. Braucht konfiguriertes SMTP. |

Dazu kommen Schalter in der Oberfläche, die nach außen wirken und ebenfalls
ausgeschaltet ausgeliefert werden: die Mail-Automatik und die Preis-Mitteilung
der Wertsicherung (§10). Welche Reihenfolge sich beim Einschalten bewährt, steht
in §11.

### Steuerbereich: zuerst nur lesen, später aktivieren

Der Steuerbereich ist standardmäßig im **Lesemodus**. Administratoren können
Jahre wechseln, vorhandene Einnahmen, Ausgaben, Anlagen und Belege prüfen,
die unverbindliche Jahreswechsel-Simulation ansehen und CSV, PDF oder ZIP
herunterladen. Der normale Ablauf „Buchung → bezahlt markieren → abholen“
setzt weder den Steuerbereich noch einen Rechnungsprozess voraus.

Schreibaktionen sind auch serverseitig gesperrt: Ausgaben und Vorlagen anlegen,
Ausgaben stornieren, Belege hochladen, Anlagen erfassen, Steuerobjekte und
Einstellungen ändern, Zahlungen steuerlich zuordnen sowie Jahre sperren oder
entsperren. Der Lesemodus ist kein leerer Demodatenbestand: bereits vorhandene
Ausgaben, AfA und Zuordnungen gehen weiterhin in die Vorschau ein.

**Später aktivieren:** `PARKRR_TAX_WRITES_ENABLED=true` in der
App-Konfiguration setzen und die Anwendung neu starten. Bei Docker den
App-Container mit der geänderten Konfiguration neu erstellen; ein bloßes
`docker restart` übernimmt keine geänderten Umgebungsvariablen. Bei mehreren
App-Replikaten denselben Wert auf allen Replikaten setzen. Anschließend ist die
Bearbeitung für Administratoren freigegeben. Es werden dadurch keine Rechnungen,
Ausgaben oder Importe erzeugt und keine vereinbarten Preise neu berechnet.
Eine Freigabe in dieser Dokumentation aktiviert keine laufende Instanz.

**Wieder nur lesen:** auf `false` zurückstellen und genauso neu starten bzw.
neu erstellen. Daten werden dabei weder gelöscht noch zurückgesetzt.
Bereits abgeschlossene Steuerjahre bleiben gesperrt und schützen weiterhin
auch normale Zahlungskorrekturen. Zum Entsperren ist die bewusste Aktivierung
der Steuer-Schreibfunktionen nötig; der Lesemodus umgeht diesen Schutz nicht.

**Im Voraus bezahlte Perioden:** Eine laufende Periode, die als ganz bezahlt markiert
ist, wird erst gebucht, wenn sie vorbei ist, dann aber mit dem Tag der Markierung. Bis
dahin nennt die Steuerseite sie mit Betrag als „noch nicht gebucht“; in den Zahlen des
Jahres fehlt sie so lange, und das Jahr lässt sich nicht abschließen. Parkrr bucht von
selbst: Beim Start und danach stündlich sieht es nach, welche Perioden vorbei sind. Jede
endet spätestens mit dem Kalenderjahr; nach dem Jahreswechsel steht dem Abschließen also
keine laufende Periode mehr im Weg. Weder „Jahr abschließen“ noch „Jahr entsperren“ bucht
etwas. Fehlt einem Jahr, das eine ältere Version abgeschlossen hat, eine solche Zahlung,
sagt es die Steuerseite; gebucht wird sie erst, wenn das Jahr entsperrt und die Periode
vorbei ist. Die Exporte (CSV, PDF, ZIP) weisen auf fehlende Zahlungen nicht hin: Vor dem
Weitergeben auf der Steuerseite nachsehen. In einem abgeschlossenen Jahr lässt sich eine
laufende Periode nicht als ganz bezahlt markieren. Eine Markierung, deren Zahlung noch
nicht gebucht ist, lässt sich nur zurücknehmen oder ersetzen, solange ihre Periode läuft
und das Jahr offen ist; sonst lassen sich auch ihre Position und ihre Person nicht löschen.
Eine Pauschale lässt sich ab ihrer ersten bezahlten Periode ohnehin nicht löschen. Ist die
Periode vorbei, bleibt die Markierung stehen, bis die Zahlung gebucht ist, auch wenn das
erst bei einem späteren Versuch gelingt. Die gebuchte Zahlung ist geschützt wie jede andere
(siehe „Schutz bestehender Preise und Periodenzahlungen“).

Die Aktivierung ist keine steuerliche Abnahme. E1b bleibt eine Vorschau,
KU-Voraussetzungen und maßgebliche Jahres-/Vorjahresumsätze müssen fachlich
geprüft werden. Eine Importvorschau für externe AfA-/Jahreskorrekturen ist vorhanden;
die dauerhafte Übernahme und ein vollständiges jahresbezogenes E1b-Mapping fehlen.
Eine vorhandene einfache AfA-Berechnung ersetzt diese Prüfung nicht.

### Optionale Jahresprüfung ohne Speicherung

Unter „Jahresprüfung vorbereiten · Vorschau“ lassen sich für 2025 und 2026
gesondert ermittelte Jahres-/Vorjahresumsätze eingeben. Leere Angaben bleiben
unbekannt; Zahlungseingänge werden nur zum Vergleich angezeigt, nicht als
maßgeblicher Umsatz übernommen. Die Vorschau ist keine Bestätigung der
KU-Berechtigung. Quelle und Prüferangabe sind deine Eingaben, keine von Parkrr
verifizierten Nachweise.

„Einzelnen Jahreswechsel prüfen“ benötigt tatsächliche Zahlung, vertragliche
Fälligkeit, wirtschaftliches Bezugsjahr und die Angabe, ob der Vorgang regelmäßig
wiederkehrt. Einnahmen und Ausgaben werden unterstützt. Das hinterlegte
15-Tage-Prüffenster stützt sich ergänzend auf eine archivierte BMF-Auslegung;
es ersetzt keine aktuelle Einzelfallprüfung. Kein Ergebnis verschiebt Beträge
in den Berichten. Der JSON-Download ist ein lokaler Prüfentwurf, kein Importformat
für bestätigte Jahreskorrekturen. Beim Verlassen der Ansicht gehen Eingaben
verloren, sofern du keinen Entwurf heruntergeladen hast.

### Externe Jahreswerte als Datei prüfen

„Externe Jahreswerte prüfen · Importvorschau“ ist eine getrennte, standardmäßig
eingeklappte Ansicht für Administratoren. Sie funktioniert auch im Lesemodus und
bei abgeschlossenen Jahren, weil sie keine Steuerdaten liest oder schreibt.
Wähle ein vorhandenes Steuerobjekt und eine UTF-8-JSON-Datei (maximal 64 KiB,
1 bis 100 Einträge). Bei genau einem Objekt ist es vorausgewählt. Erst „Datei
prüfen“ sendet den Inhalt an den eigenen Parkrr-Server, nicht an einen externen
Dienst. Jahr und Objekt der geprüften Datei müssen zur Ansicht passen.

Die Beispieldatei enthält erfundene Werte und Herkunftsangaben; vor einer echten
Prüfung vollständig ersetzen. Dateiformat Version 1: `year` (2025 oder 2026),
`property_id`, `source`, `reviewer` und `entries`. Jeder Eintrag enthält eine
eindeutige `external_id` (1–64 Zeichen: Buchstaben/Ziffern, danach auch `._:-`),
`kind`, `amount_eur` als Dezimaltext und `description`. Herkunft, Prüferangabe
und Beschreibung sind einzeilig, nicht leer und jeweils höchstens 1000 UTF-8-Bytes.

- `income_adjustment`: positive oder negative Einnahmenkorrektur.
- `expense_adjustment`: positive oder negative Werbungskostenkorrektur.
- `external_depreciation`: nicht negativer externer AfA-Wert, **kein Zusatz** zur
  bereits in Parkrr erfassten AfA.

Beträge benötigen einen Dezimalpunkt und höchstens zwei Nachkommastellen,
keine Tausendertrennung oder Exponentialnotation; zum Beispiel `"-20.00"`.
Einzelbeträge und endgültige Gruppensummen sind auf jeweils eine Milliarde EUR
im Betrag begrenzt. Doppelte JSON-Felder, unbekannte Felder, doppelte externe IDs
innerhalb der Datei und ungenaue Beträge werden abgewiesen. Die Vorschau zeigt
drei getrennte Summen, keinen neuen Jahresüberschuss. Bestehende Zahlungen,
Werbungskosten, AfA, E1b und ZIP-Exporte bleiben unverändert.

Quelle und Prüferangabe sind nicht verifiziert. Die API prüft keine Existenz der
Objekt-ID; die Oberfläche gleicht sie mit dem gewählten vorhandenen Objekt ab.
Es gibt keinen Abgleich gegen Bestandsdaten oder früher geprüfte Dateien.
Wiederholtes Prüfen erzeugt keinen Eintrag. „Vorschau herunterladen“ sichert einen
Prüfnachweis im Format `parkrr-tax-import-preview`, kein FinanzOnline- oder
Übernahmeformat. Zum erneuten Prüfen die ursprüngliche Eingabedatei verwenden.
Eine neue Datei, eine andere Objektwahl oder „Auswahl verwerfen“ entfernt das
bisherige Ergebnis; nach einem Fehler bleibt die Auswahl für einen Retry erhalten.
Beim Verlassen der Ansicht wird nichts lokal gespeichert.

### Schutz bestehender Preise und Periodenzahlungen

Neue normale Buchungen übernehmen den aktuellen Tarif. Bestehende Buchungen
behalten ihren vereinbarten Betrag, auch bei künftigem Mietbeginn. Bezieht eine
Altbuchung ihren Preis noch dynamisch aus dem Tarif, wird dessen betroffener
Preis nicht geändert (409 mit Anzahl der abhängigen Buchungen). Bestätige solche
Preise nach Prüfung einzeln oder lege einen neuen Tarif an. Es gibt keinen
automatischen Preis-Backfill. „Erneut einstellen“ kopiert weiterhin bewusst den
alten vereinbarten Preis, einschließlich Sonder- und Nullpreisen.

Vorläufiger Historien-Schutz: Betrag ersetzen, Bezahlt zurücksetzen oder die
Pauschale/Nebenkostenquelle löschen wird mit 409 abgewiesen, sobald dadurch
vorhandene Periodenzahlungen verloren gingen. Das gilt auch für stornierte
Historie und für eine im Voraus bezahlte, noch nicht gebuchte Periode, sobald sie
vorbei oder ihr Steuerjahr abgeschlossen ist. Betrag, Zahlungsdatum, Zuordnungen
und Quelle bleiben unverändert.
Neue einzelne Perioden können weiter bezahlt werden; eine identische aktive
Periodenmarkierung erzeugt keinen zweiten Eingang.

Der Pauschalen-Gesamtschalter setzt intern alle Perioden neu auf und ist deshalb
bei vorhandenen Zahlungen ebenfalls gesperrt. Der Nebenkosten-Gesamtschalter darf
neue Perioden ergänzen, aber keine vorhandenen Teilbeträge ersetzen. Für echte
Korrekturen fehlt noch der geprüfte Perioden-Storno-/Neubuchungsablauf. Nicht als
Umgehung den Beleg löschen oder eine zusätzliche Zahlung erfassen. Ein bloßes
Zurücksetzen des Bezahlt-Häkchens wäre ohnehin kein tatsächlicher Geldrückfluss.

### Steuer-ZIP und Ausrollprüfung

Das ZIP liest alle Daten einschließlich Belegen aus demselben lesenden
Datenbank-Snapshot. Nach dessen Materialisierung wird die Verbindung freigegeben;
ein langsamer Download hält sie nicht offen. Fehlende Altverknüpfungen werden
weiterhin als Lücken ausgewiesen, nicht rekonstruiert.

Für Belege gilt standardmäßig ein Gesamtlimit von 24 MiB unkomprimierter Daten
je Export: `PARKRR_TAX_EXPORT_MAX_RECEIPT_MB` (ganze Zahl von 1–1024). Ein leerer
Wert nutzt den Standard; ein ungültiger Wert verhindert den Anwendungsstart,
statt unbemerkt ein anderes Limit zu verwenden. Die Belege liegen während des
Downloads in einer privaten temporären Datei. Im gehärteten Container sind
32 MiB `/tmp` vorgesehen. Vor größeren Limits ein ausreichend großes privates
Volume über `TMPDIR` bereitstellen; parallele Exporte benötigen entsprechend
mehr Platz. Zu wenig Speicher beendet den Export ohne Finanzänderung.

Diese Ergänzungen enthalten keine SQL-Migration und keine automatische
Bestandskorrektur. Vor dem Ausrollen trotzdem Zielversion und bereits
ausstehende ältere Migrationen prüfen, Finanzsummen/Legacy-Preise abgleichen,
ein verschlüsseltes Backup erstellen und genau dieses isoliert wiederherstellen.
Die synthetischen Restore-Tests ersetzen keine Prüfung deines tatsächlichen
Backups. Erst Dev-Abnahme, dann gesonderte Produktionsfreigabe.

Ein Rückfall auf ältere App-Versionen kann die neuen Schutzregeln wieder
entfernen. Dabei keine neuen Zahlungen löschen und keine ältere Datenbank über
zwischenzeitliche Vorgänge zurückspielen. Die spätere R03-Indexänderung braucht
einen eigenen Übergangs-/Rollbackplan: alte Backfill-Abfragen dürfen nicht
ungeprüft gegen einen geänderten Unique-Index laufen.

## 5. Kundenportal

Ein Portal-Link ist ein GEHEIMNIS mit Ablaufdatum (Person → „Portal-Link"):
wer ihn hat, sieht Saldo, Rechnungen (mit Zahlungs-QR), Gefährte und
Übergabeprotokolle dieser Person — ohne Anmeldung. Deshalb:

- Links nur über den vorgesehenen Versand (oder persönlich) weitergeben, nie in
  öffentliche Kanäle.
- Kompromittiert? Person → Portal-Links → widerrufen. Wirkt sofort.
- Das Portal kann nichts ändern: Kundenwünsche (Kontaktdaten, Abholtermin)
  landen als Anfrage auf dem Dashboard und werden dort übernommen — oder nicht.
- Abgelaufene Links räumen sich selbst auf (stündlicher Sweep).
- Auch Verlängerung und „Kurz abholen“ (Ruhezeit) sind im Portal nur Anfragen,
  die du übernimmst. Einen Abholtermin wählen Kunden aus den freien
  Abholzeitfenstern; einen hinterlegten Einstellvertrag lesen sie und nehmen ihn
  im Portal an (§10).

## 6. Nachweise und Aufbewahrung

- **Rechnungen sind unveränderlich** (Datenbank-Trigger, BAO §131/§132):
  Korrektur = Storno + neue Rechnung. Das Storno-Dokument nennt die stornierte
  Nummer.
- **Übergabeprotokolle sind unveränderlich**, sobald unterschrieben.
- **DSGVO-Löschung** (Person → anonymisieren): leert die Personenzeile,
  widerruft Portal-Links, leert Betreff und Adressen in der Mail-Warteschlange
  und entfernt Name+Unterschrift aus den Übergabeprotokollen — die Belege selbst bleiben (aufbewahrungspflichtig).
  Konten ausscheidender MITARBEITER dagegen: **sperren statt löschen**
  (Benutzerverwaltung → „Zugang sperren"), sonst verlieren Rechnungen und
  Zahlungen ihre Urheber-Zuordnung.
- **Änderungsprotokoll nach einer Anonymisierung:** Frühere Einträge zur Person
  (Anlegen und Ändern mit Name, E-Mail, Telefon, Adresse) bleiben bewusst
  stehen; der Anonymisierungs-Eintrag selbst enthält keine Personendaten.
  Begründung: Das Protokoll ist der Nachweis, wem welche Rechnung, Mahnung oder
  Mitteilung an welche Adresse ging — Teil der Aufzeichnungen, die sieben Jahre
  nachvollziehbar bleiben müssen (BAO §131/§132), und Beleg für mögliche
  Rechtsansprüche. Art. 17 Abs. 3 lit. b und e DSGVO nehmen solche Daten von der
  Löschpflicht aus; Art. 5 Abs. 2 verlangt die Nachweisbarkeit. Damit die
  Einträge nur diesem Zweck dienen: lesen und exportieren können sie **nur
  Admins**, ändern niemand (append-only, Hashkette), und nach Ablauf von
  `PARKRR_AUDIT_RETENTION_DAYS` löscht Parkrr sie automatisch. Der Standard von
  2555 Tagen sind rund sieben Jahre, nicht genau sieben Kalenderjahre
  (Schalttage). Wer eine exakte Frist braucht — BAO §132 zählt ab dem Ende des
  Kalenderjahres —, stellt einen entsprechend größeren Wert ein. Wer
  anonymisieren lässt, erfährt auf Nachfrage genau das. Diese Abwägung einmal mit
  Steuer- bzw. Datenschutzberatung bestätigen. Eine kürzere Frist träfe alle
  Einträge außer Rechnungen, Zahlungen, Abrechnung, Pauschalen und Nebenkosten,
  nicht nur diese. Deren Einträge bleiben dauerhaft — bis auf Mahn-Vermerke
  (Aktion „remind“), die wie Anmeldungen und Backup-Meldungen nach
  `PARKRR_AUDIT_RETENTION_SHORT_DAYS` (Standard 365 Tage) entfallen.
- **Datenauskunft (Art. 15 DSGVO):** Person → „Datenauskunft (ZIP)“ (nur
  Admins) packt alle Daten zur Person in ein Archiv, samt Rechnungs- und
  Übergabe-PDFs, Fotos, Anhängen und Mail-Protokoll. Der Abruf steht im
  Änderungsprotokoll.
- **Zustandsfotos** hängen am Übergabeprotokoll, lassen sich bis 24 Stunden
  danach ergänzen und sind einzeln nicht löschbar.
- **Angenommene Einstellverträge** liegen als PDF bei der Person, in genau der
  Version, die der Kunde gelesen hat.
- **Warteliste:** kein Eintrag ohne Einwilligung; Einträge werden nach
  zwölf Monaten gelöscht.
- **Revisionsexport** (Audit-Log): JSONL, jede Zeile durch eine SHA-256-Kette an
  alle vorigen gebunden. Das Manifest am Ende (Zeilenzahl + Endglied) getrennt
  ablegen; jeder spätere Export lässt sich dagegen prüfen — mit nichts als
  SHA-256, ohne Parkrr.

## 7. Überwachung (optional)

`/metrics` liefert Prometheus-Metriken (per `PARKRR_METRICS_TOKEN` schützen!).
Fertige Startpunkte liegen im Repo: `ops/prometheus-alerts.yml` (Erreichbarkeit,
5xx-Quote, p95-Latenz, DB-Pool, Neustart-Schleife) und
`ops/grafana-dashboard.json` (importierbar). Die Schwellwerte sind bewusst
unempfindlich — nachschärfen gehört zum Betrieb.

## 8. Wenn etwas klemmt

| Symptom | Erster Griff |
|---|---|
| Anwendung startet nicht | Container-Log: `slog fatal`-Zeile lesen. Häufig: fehlende Pflicht-Variable, unbekannte `PARKRR_TIMEZONE`, veränderte Migration (§3). |
| Alles langsam | Grafana/`parkrr_db_pool_*`: wartet die Anwendung auf DB-Verbindungen? Dann Langläufer in `pg_stat_activity` suchen, nicht den Pool vergrößern. |
| Viele 429 im Log | Der Per-IP-Limiter (`PARKRR_RATE_LIMIT_PER_MIN`, Default 600). Hinter einem Reverse-Proxy `PARKRR_TRUSTED_PROXY` + CIDRs setzen, sonst zählen alle Nutzer als eine IP. |
| Login klemmt trotz richtigem Passwort | Konto gesperrt? (Benutzerverwaltung). Lockout nach Fehlversuchen? 10 Minuten warten. `disabled`-Konten bekommen absichtlich dieselbe Meldung wie falsche Zugangsdaten. |
| Kein Admin kommt mehr hinein | `PARKRR_ADMIN_PASSWORD_FORCE=true` setzen und neu starten: Es gilt wieder das Passwort aus `PARKRR_ADMIN_PASSWORD`, die Sperre ist aufgehoben. Danach auf `false` zurück. Eigene Compose-Dateien und Portainer-Stacks müssen die Variable an die Anwendung durchreichen. |
| Backup-Kachel rot | Änderungsprotokoll → Aktion „Backup fehlgeschlagen": dort steht die Stufe (Dump, Prüfung, Upload) samt Fehler. Ein fertig geschriebenes, aber nicht bestätigtes Archiv liegt als `….unverified.dump.enc.part` im Backup-Ordner, bis das nächste fertig geschrieben ist oder der Platz ausgeht. |
| Mail kommt nicht an | Audit-Log → „E-Mail-Versand": jeder Versuch mit SMTP-Diagnose. |
| Rechnung oder Mahnung ging nicht automatisch raus | Mail-Automatik eingeschaltet (§10)? Für Rechnungen außerdem: Läuft der automatische Rechnungslauf (`PARKRR_AUTO_INVOICE_CRON`, §4)? Bei der Person „Nicht automatisch mahnen" gesetzt? Danach Audit-Log → „E-Mail-Versand". Eine Sendung mit „Zustellung unklar" wiederholt Parkrr absichtlich nicht von selbst, damit nichts doppelt ankommt. Wählen Sie an der Rechnung unter „Versand" oder in der Warteschlange „Ist angekommen" oder „Erneut senden". Mit „Erneut senden" gilt die erste Sendung als nicht angekommen, das lässt sich nicht zurücknehmen. Steht dort „nicht verbucht", hat der Mailserver die Mahnung angenommen, nur der Eintrag fehlt; dann gibt es nur „Ist angekommen". Bei einer Mail, die in einer zurückgespielten Sicherung noch nicht zugestellt war, kennt Parkrr Zeitpunkt und Adresse nicht; es zählt der Tag Ihrer Bestätigung. Bei einer Mahnung geht bis zu Ihrer Wahl für diese Rechnung keine weitere hinaus, auch nicht von Hand. |
| Startseite zeigt bei einer Halle keine Prozent | Der Text daneben nennt den Grund: Der Grundriss ist noch nicht gezeichnet, er lässt keine nutzbare Fläche übrig, oder sie lässt sich nicht berechnen (mehr als 200 Sperrflächen oder unmögliche Maße). Im Grundriss-Editor beheben. |
| Ruhezeit lässt sich nicht eintragen (409) | Der Monat ist schon abgerechnet; die Meldung nennt den frühesten möglichen Tag. Eine Korrektur geht über Storno und Gutschrift. |
| Hallendienst sieht keine Beträge | Gewollt (§10, Rollen). |

## 9. Demo & Spielwiese

`parkrr seed-demo` befüllt eine FRISCHE Datenbank mit erkennbaren Demo-Daten
(Präfix „Demo:", idempotent). Auf einer Datenbank mit echten Personen verweigert
das Kommando den Dienst — absichtlich und ohne `--force`.

## 10. Die Funktionen aus dem Ausbau (Oktober 2026)

Je Bereich: was es tut, wo es liegt und was ausgeschaltet ausgeliefert wird. Alles
mit Wirkung nach außen ist aus, bis du es einschaltest.

### Rollen

Neben Administrator, Bearbeiter und Nur-Lesen gibt es zwei Rollen (Benutzer →
Rolle):

- **Buchhaltung** liest alles, dazu Steuerbereich und Exporte, und schreibt sonst
  nichts. Gedacht für Steuerberatung oder Buchhaltung.
- **Hallendienst** platziert Gefährte in der Hallenansicht, macht Übergaben und Fotos,
  erledigt Serviceaufgaben, gibt Schlüssel aus und tippt bei Rückkehr aus einer
  Ruhezeit „Ist zurück“. Beträge sieht er nirgends; der Server schwärzt sie und
  lehnt Geld-Seiten ab. Seine Startseite ist „Heute in der Halle“. Den Grundriss
  ändern weiterhin nur Bearbeiter.

Die Rechte prüft der Server, nicht nur die Oberfläche: Jede Route ist für jede
Rolle getestet.

### Halle und Betrieb

- **Flächenauslastung:** Startseite und Hallenansicht zeigen dieselbe Zahl, belegte
  m² (alle Plätze im Plan, auch leere) geteilt durch die nutzbare Fläche (Hallenfläche
  ohne Fahrstraßen und Sperrflächen). Sie wird jedes Mal aus dem gespeicherten Grundriss gerechnet. Ohne
  Grundriss zeigt die Startseite nur die Zahl der Gefährte.
- **Platz vorschlagen** (Hallenansicht, beim Einstellen): bis zu vier gültige Stellen,
  bewertet nach Strom, Abholtermin und dichtem Packen. Steht der Platz vom
  letzten Mal noch leer in der Halle, kommt er zuerst; beim Saisonwechsel ist das
  der Platz des Vorjahres. Die Vorschläge erscheinen von selbst.
- **Zustandsfotos** gehören zur Übergabe, mit festen Ansichten und einer
  Schadenliste (siehe §6).
- **Serviceaufgaben** (Menü): fällig nach Intervall, je Gefährt, Tarif, für alle
  eingelagerten oder alle mit Ladebedarf. „Erledigt“ hakt nur ab; „Erledigt + Betrag“
  bucht die Leistung zusätzlich als Zusatzkosten (nur Administrator und Bearbeiter).
- **Schlüsselbuch** (Menü): Schlüssel, Handsender und Karten mit Ausgabe und
  Rückgabe. Bei Codes nur die Bezeichnung eintragen („Tor Nord“), nie den Code selbst.
  Eine Person mit offenem Zugangsmittel
  lässt sich nicht löschen.
- **Wochenliste** (Kalender, „Woche als PDF“) und **Etikettenbogen** (Seite der Garage,
  je Halle „Etiketten“) als Seite zum Ausdrucken.
- **Kalender-Abo** (Einstellungen): Abholungen und Einlagerungen im eigenen
  Kalender, ohne Namen und Beträge. Die Adresse ist ein Geheimnis wie ein
  Portal-Link; gespeichert wird nur ihr Hash, widerrufen geht jederzeit.

### Saison und Kunden

- **Saisonwechsel** (Gefährte): stellt abgeholte Gefährte der letzten zwölf
  Monate in einem Zug neu ein, wahlweise zum aktuellen Tarif und als Reservierung
  ab dem neuen Beginn. Jede Kopie merkt sich ihren Vorgänger. Was schon wieder
  eingestellt ist, fehlt in der Auswahl.
- **Warteliste** (Personen → Warteliste): Interessenten ohne freien Platz; nur
  mit Einwilligung, Löschung nach zwölf Monaten.
- **Abholzeitfenster** (Einstellungen): Wochenfenster, aus denen Kunden im Portal
  einen freien Zeitpunkt wählen. Ohne Fenster nennen Kunden wie bisher ein
  Wunschdatum; sind alle Zeitpunkte belegt, steht das dort.
- **Verlängerung und „Kurz abholen“** fragen Kunden im Portal an; beides landet
  als Kundenwunsch auf dem Dashboard (§5).

### Geld und Recht

- **Kontoauszug** (Menü): camt.053 einlesen. Es zählen nur gebuchte Gutschriften,
  ein Auszug wird nie doppelt eingelesen. Parkrr schlägt die Rechnung über die
  Nummer im Verwendungszweck vor, sonst über Betrag und Name; bei Mehrdeutigkeit
  keine. Gebucht wird erst beim Zuordnen.
- **Kautionen** (Personenseite): eigenes Konto. Erhaltene und zurückgezahlte
  Kautionen sind kein Erlös; ein Einbehalt braucht einen Grund. Die Übergabe bei
  der Abholung erinnert an eine offene Kaution.
- **Wertsicherung** (Tarife & Dienste → Wertsicherung (VPI)): VPI-Werte trägst du
  selbst ein, je Tarif Basismonat und Schwelle. Die Vorschau zeigt alt und neu je
  Gefährt; angepasst wird erst ab Beginn der nächsten Periode. Pauschalen bleiben
  fest. Die Mitteilung an Kunden per Mail ist eine eigene Wahl beim Anpassen.
- **Einstellvertrag** (Einstellungen, nur Admins): versionierte Vorlage mit
  Platzhaltern. Sobald eine Vorlage gespeichert ist, lesen und nehmen Kunden sie
  im Portal an.
- **Datenauskunft** nach Art. 15 DSGVO: siehe §6.

### Ruhezeit („Kurz weg“)

Ein eingelagertes Gefährt ist ein paar Wochen unterwegs (Urlaub, Messe) und kommt
zurück. Am Gefährt: „Kurz weg …“, danach „Ist zurück“, „+1 Woche“ oder „Doch
abgeholt“.

- Miete und gebundene Nebenkosten ruhen tagesgenau ab dem ersten Tag, ohne
  Haltegebühr. Unter einer Pauschale wird die Ruhezeit nur vermerkt.
- Eine offene Ruhezeit ruht weiter, bis jemand „Ist zurück“ tippt; nichts springt
  von selbst auf volle Miete zurück. Die Heute-Liste meldet fällige Rückkehren.
- Der Platz wird standardmäßig gehalten; freigeben geht erst am Abfahrtstag. Bei „Ist
  zurück“ steht das Gefährt wieder auf seinem freigegebenen Platz. Ist der inzwischen
  belegt oder haben sich die Maße geändert, bleibt es ohne Platz: Der Hinweis führt in
  die Halle, wo es neu einzustellen ist.
- Abgerechnete Monate sind gesperrt. Vorab Bezahltes verschiebt „bezahlt bis“
  um die Ruhetage.

### Mail-Automatik

Alle Mails laufen über eine Warteschlange. Fehlschläge versucht Parkrr nach
1 Minute, 5 und 30 Minuten, 2 und 6 Stunden erneut; den Verlauf zeigt Audit-Log →
„E-Mail-Versand“. Auch eine von Hand verschickte Rechnung läuft über die
Warteschlange; nur eine von Hand ausgelöste Zahlungserinnerung geht sofort.

Die Schalter liegen unter Rechnungs-Einstellungen → Mail-Automatik und sind aus:

| Schalter | Wirkung |
|---|---|
| Rechnungen aus dem automatischen Lauf per Mail senden | Nach dem Rechnungslauf geht jede neue Rechnung als PDF an die Person. Wirkt nur mit `PARKRR_AUTO_INVOICE_CRON`. |
| Automatisch mahnen | Zahlungserinnerung, 1. und 2. Mahnung nach den eingestellten Tagen. Eine Stufe zählt erst, wenn die Mail zugestellt ist. Personen lassen sich einzeln ausnehmen („Nicht automatisch mahnen“). |
| Erinnerung vor Vertragsende (Tage) | So viele Tage vor dem Ende eine Mail: verlängern oder Abholtermin vereinbaren. Je Gefährt und Ende genau einmal. 0 = aus. |

## 11. Einführung in zwei Schritten

Erst alles ohne Kundenkontakt, nach etwa zwei Wochen die Mail-Automatik. So
fällt eine falsche Einstellung auf, bevor ein Kunde eine falsche Mail bekommt.
Alles ist freiwillig; was du nicht nutzt, bleibt einfach aus.

**Schritt 1, ohne Kundenkontakt:**

1. Update eingespielt (§3), Backup-Kachel grün.
2. Bei Bedarf Konten für Buchhaltung und Hallendienst anlegen und mit dem
   Hallendienst-Konto einmal ausprobieren.
3. Serviceaufgaben anlegen, Schlüsselbuch füllen.
4. Einen Kontoauszug einlesen und die Vorschläge prüfen.
5. Wertsicherung: VPI-Werte eintragen und die Vorschau ansehen, noch nichts
   anpassen.
6. Ab und zu Audit-Log → „E-Mail-Versand“ ansehen: Nichts darf hängen bleiben.

**Schritt 2, nach etwa zwei Wochen** (SMTP eingerichtet, Verkäufer-Pflichtangaben
vollständig; für den Rechnungsversand außerdem der automatische Rechnungslauf,
`PARKRR_AUTO_INVOICE_CRON`, §4):

1. Die drei Mail-Schalter einzeln einschalten, mit ein paar Tagen Abstand, und
   danach jeweils den E-Mail-Versand ansehen. Vor dem automatischen Mahnen die
   Personen ausnehmen, die keine Mahnung bekommen sollen.
2. Einstellvertrag-Vorlage speichern.
3. Abholzeitfenster eintragen.
4. Die erste Wertsicherung anpassen, mit Mail an die Kunden nur, wenn gewollt.

## Hallenansicht

Jede Halle öffnet in der Hallenansicht:

- **Finden:** links die Liste, oben das Suchfeld (Name, Kennzeichen, Person,
  Platznummer). Treffer sind im Plan hervorgehoben. Am Telefon zuerst die Liste;
  ein Tipp öffnet den Plan mit dem Gefährt.
- **Einstellen:** Reiter „Nicht platziert“, Gefährt antippen. Der Plan zeigt bis zu
  vier freie Stellen; eine antippen oder selbst auf den Plan tippen, dann „Hier
  einstellen“. Rot heißt: hier geht es nicht, der Grund steht dabei.
  Fehlen die Maße oder stimmen sie nicht: „Maße“ im selben Feld, die Vorschläge
  richten sich danach.
  Ist der letzte Platz des Gefährts noch leer im Plan dieser Halle, etwa nach einer
  Abholung, und passt es dorthin, steht er als „Bisheriger Platz“ oben, nach „Erneut
  einstellen“ als „Vorjahresplatz“. Nach „Aus dem Plan nehmen“ gibt es ihn nicht mehr.
- **Symbol und Strom:** Gefährt antippen; unten im Feld stehen „braucht Strom“ und
  das Symbol, mit dem es im Plan gezeichnet wird.
- **Umsetzen:** Gefährt antippen, „Umsetzen“. Gespeichert wird erst mit „Hier
  abstellen“; danach gibt es einige Sekunden „Rückgängig“, außer die alte Stelle war
  ungültig.
- **Darstellung:** oben im Plan „Symbol“, „Foto“ oder „Rechteck“ wählen. „Foto“ zeigt
  das erste Foto des Gefährts, ohne Foto bleibt das Symbol. Der Browser merkt sich die Wahl.
- **Mehrere gemeinsam:** „Mehrere wählen“ über der Liste, dann Gefährte in der Liste
  oder im Plan antippen. Am PC geht auch Umschalt + Klick oder ein Rahmen mit
  Umschalt + Ziehen. „Gemeinsam verschieben“ hält die Abstände untereinander,
  „Aus dem Plan nehmen“ stellt alle unter „Nicht platziert“ (nach einer Rückfrage);
  Plätze von Gefährten, die gerade „Kurz weg“ sind, lässt es dabei stehen.
  Gespeichert wird alles oder nichts. Der Knopf „… rückgängig“ über der Liste nimmt den
  letzten gemeinsamen Schritt zurück, danach den davor. Das geht, solange niemand die
  Gefährte oder ihre Plätze geändert hat (umgestellt, neu vermessen, Status, „ohne
  Abstand zu den Nachbarn“) und niemand den Grundriss oder den „Abstand“ der Halle. Ist
  eines der verschobenen Gefährte kurz weg und sein Platz reserviert, geht es erst
  wieder, wenn es zurück ist; wurde der Platz dabei freigegeben, geht es nicht mehr.
  Haben sich Gefährte vorher überschnitten, gibt es kein Rückgängig.
- **Zurücknehmen:** Der Hinweis nach einem Schritt bietet einige Sekunden „Rückgängig“
  an, am PC geht auch Strg + Z. Mehrere Schritte gehen einzeln zurück, der neueste
  zuerst. Das geht auch noch von einer anderen Seite aus; eine Meldung sagt dann, ob es
  geklappt hat. Ist der Server gerade nicht zu erreichen, sagt sie das und bietet
  „Rückgängig“ noch einmal an.
- **Plätze bei „Kurz weg“:** Bleibt der Platz reserviert, steht das Gefährt weiter im
  Plan. Einzeln angetippt lässt es sich nach einer Rückfrage aus dem Plan nehmen; bei
  der Rückkehr braucht es dann einen neuen Platz. Wurde der Platz bei „Kurz weg“
  freigegeben, bleibt er als leerer Platz im Plan, weiter mit dem Namen des Gefährts. Er
  zählt als belegt, und ein anderes Gefährt lässt sich dort nicht einstellen. Umsetzen
  lässt er sich; entfernen erst, wenn das Gefährt zurück oder „Doch abgeholt“ ist. Mit
  geänderten Maßen kommt es nicht von selbst auf ihn zurück, denn ob es dort noch
  passt, prüft erst das Einstellen.
- **Leere Plätze:** Nach einer Abholung bleibt der Platz leer im Plan stehen und zählt
  weiter als belegt. Antippen und „Aus dem Plan nehmen“ macht die Stelle für andere frei;
  den „Bisherigen Platz“ gibt es für das Gefährt dann nicht mehr.
- **Drehen und Einrasten:** das gewählte Gefährt direkt ziehen; es rastet bündig an
  Wänden, Flächen und Nachbarn ein (mit Mindestabstand, wenn er eingeschaltet ist).
  Der runde Griff dreht es in 15°-Schritten, mit Alt frei; „Drehen“ dreht um 90°.
- **Weg zur Fahrstraße:** Vorschläge nennen nur Stellen, von denen ein Weg zur
  Fahrstraße, zu einem Tor, einer Tür oder einem Notausgang führt und die niemanden
  zuparken. Hat die Halle nichts davon, wird der Weg nicht geprüft. Von Hand geht jede
  freie Stelle; fehlt der Weg oder wird jemand zugeparkt, steht das als Warnung dabei.
  Ausnahme: „Bisheriger Platz“ und „Vorjahresplatz“ werden auch ohne Weg
  vorgeschlagen, dann mit dieser Warnung.
- **Alle automatisch einstellen** (Reiter „Nicht platziert“, ab zwei Gefährten):
  füllt zuerst freie nummerierte Plätze, ordnet den Rest so an, dass jedes eingestellte
  Gefährt einen Weg hinaus behält. Wer keinen Platz findet, bleibt unter „Nicht
  platziert“; bereits platzierte bleiben stehen. Danach gibt es einige Sekunden
  „Rückgängig“. Wer die Halle verlässt, bevor alle stehen, bricht das Einstellen ab: Der
  Hinweis sagt dann, wie viele stehen, und bietet das „Rückgängig“ für diese an.
- **Zahlen:** unten rechts im Plan (nicht am Telefon) freie, belegte und ausgenommene
  Fläche, Hallenmaße und Torhöhe.
- **Einfärbung:** „Strom“ zeigt, wer Strom braucht und außerhalb des Strombereichs
  steht (wenn die Halle einen hat); „Abholung“, wessen Mietende in den nächsten 14 Tagen
  liegt oder überfällig ist.
- **Nummerierte Plätze:** im Grundriss-Editor mit dem Werkzeug „Plätze“ (P) ein
  Rechteck aufziehen und Anzahl und Nummern wählen. Nach „Übernehmen“ zeigt die Halle,
  wie viele Plätze frei sind, und schlägt passende freie Plätze zuerst vor (bei
  Strombedarf zuerst Stellen mit Strom). „Platzschild“ druckt ein Schild mit QR-Code.
- **Grundriss bearbeiten:** nur Administrator und Bearbeiter, ab 1024 Pixel Breite.
  Der Editor arbeitet an einem **Entwurf**; der gültige Grundriss ändert sich erst mit
  „Übernehmen“. Der Entwurf speichert sich selbst und bleibt nach dem Schließen
  erhalten.
- **Scannen:** liest Etiketten und Platzschilder in Chrome und Edge auf Android und am
  Mac. Wo der Browser das nicht kann (Windows, iPhone), öffnet die Kamera-App des
  Telefons dieselben Codes.
- **Neu anordnen:** ordnet die Gefährte im Plan platzsparend neu. Stehen bleiben, was
  richtig auf einem nummerierten Platz steht, Gefährte mit Strombedarf im Strombereich,
  archivierte Gefährte und wer kurz weg ist. Die Rückfrage nennt vorher, wie viele umziehen und wer keinen
  Platz findet. „Anordnung rückgängig“ stellt alles mit einem Tipp zurück, auch
  herausgenommene Gefährte. Der Knopf bleibt, bis er benutzt oder die Seite neu geladen
  wird. Hat inzwischen jemand ein betroffenes Gefährt, seinen Platz, den Grundriss oder
  den „Abstand“ geändert, ändert er nichts, sagt das und verschwindet. Haben sich Gefährte vorher überschnitten, gibt es ihn nicht; die
  Rückfrage weist darauf hin.
- **Exportieren:** Hallenplan als PNG, PDF, SVG oder DXF.
- **Icons:** eigene Draufsicht-Bilder für Gefährte (nur Administrator und Bearbeiter,
  nicht am Telefon).
- **Bauplan** (Grundriss-Editor, Taste U): Bild oder DXF hinter den Grundriss legen,
  verschieben, auf Maß ziehen, Deckkraft wählen. Nur im Editor zu sehen.
- **Halle duplizieren:** auf der Seite der Garage „Duplizieren“. Die neue Halle bekommt
  den ganzen gültigen Grundriss mit Flächen und Plätzen, aber keine Gefährte; ein
  offener Entwurf wird nicht kopiert.
