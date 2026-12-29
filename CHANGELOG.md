# Changelog

Alle nennenswerten Änderungen an Parkrr, aus Sicht der Menschen, die es bedienen
und betreiben. Format angelehnt an [Keep a Changelog](https://keepachangelog.com/de/);
das Projekt lebt auf `dev` und wird über Pull Requests nach `main` (= Produktion)
gebracht — „Unreleased" ist, was auf `dev` liegt und den nächsten Deploy bildet.

Pflege-Regel: Jeder Batch/PR, der Verhalten ändert, trägt hier eine Zeile ein —
in der Sprache der Anwender („Rechnungen lassen sich als CSV exportieren"), nicht
der Implementierung („neue Spalte in export.go").

## [Unreleased]

### Seltene Fehler: Löschen, Formulare und Hallenplan · 28. Dezember 2026

- Wer etwas löscht und den Tab schließt oder neu lädt, solange „Rückgängig“ noch dasteht:
  Die Löschung wird jetzt noch abgeschickt. Bisher ging sie ohne Hinweis verloren. Lehnt der
  Server sie ab oder beendet das Handy die App sofort, bleibt der Eintrag stehen; ein Blick in
  die Liste beim nächsten Öffnen zeigt es.
- Was gerade gelöscht wird, bleibt aus der Liste, auch wenn man die Seite wechselt und
  zurückkommt. Bisher stand es dann bis zum Ablauf wieder da.
- Ein Formular, dessen Daten noch laden, geht nicht mehr auf, wenn man inzwischen auf einer
  anderen Seite ist.
- Die Suche schließt sich, wenn man die Seite verlässt oder die Sitzung endet. Bisher blieb
  sie über der Anmeldung stehen.
- Hallenplan ohne Internetverbindung: Der Hinweis nennt die fehlende Verbindung. Bisher hieß
  es, ein Gefährt sei „vielleicht trotzdem gespeichert“ oder es sei offen.
- Eine Person löschen oder anonymisieren, während jemand die Preise anpasst, und ein Gefährt
  duplizieren, während jemand die Person oder den Tarif ändert: Beides geht jetzt durch.
- Für Betreiber: Beim Nginx Proxy Manager bleibt „Cache Assets“ aus. Warum, steht in der
  Betriebsanleitung.
- Entfernt sind Schnittstellen des früheren Hallenplaners, die die App nicht mehr verwendet.
  Ein Browser-Tab, der seit vor dem 25. Dezember 2026 offen ist, muss neu geladen werden.

### Kleinere Fehler: Meldungen, Abmelden, Downloads und Preise · 28. Dezember 2026

- Meldungen des Servers erscheinen auf Deutsch. Bisher stand bei Ablehnungen und Fehlern
  oft ein englischer Text wie „could not save“ oder „person not found“ in der App.
- Exporte, PDFs und Sicherungen laufen nur unter dem Konto der Seite, auf der man sie
  anklickt. Hat sich im selben Browser inzwischen jemand anderes angemeldet, startet der
  Download nicht mehr unter dessen Namen, sondern die Seite sagt es.
- Das Abmelden läuft auf dem Server bis zu 15 Sekunden weiter, auch wenn die Seite nicht mehr
  wartet. Bisher brach es bei langsamer Datenbank ab, und die Sitzung konnte offen bleiben.
  Dauert es noch länger, bitte erneut abmelden.
- Ein Gefährt oder eine Pauschale speichern oder Gefährte importieren, während jemand die
  Preise anpasst: Beides geht jetzt durch. Bisher konnte eines davon mit einem Fehler
  abbrechen.

### Aktualisierte Bausteine · 28. Dezember 2026

- Der Datenbanktreiber (pgx 5.14.1) schließt vier Sicherheitslücken. Drei betreffen
  Funktionen, die Parkrr von sich aus nicht verwendet, die vierte nur die Einstellung
  `verify-ca`.
- Für Betreiber mit externer Datenbank: `verify-ca` ohne eigenes Stammzertifikat prüft jetzt
  auch den Servernamen. Passt er nicht zum Zertifikat, gibt es keine Verbindung. Empfohlen
  bleibt `verify-full`; mit der mitgelieferten Datenbank ändert sich nichts.
- Grafana im optionalen Monitoring ist auf 13.4.1 aktualisiert, eine Version mit
  Sicherheitskorrekturen.

### Prüfung aller Bereiche: Geld, Import, Halle und Betrieb · 27. Dezember 2026

**Geld und Belege**

- Kontoauszug: Abbuchungen innerhalb einer Sammelbuchung gelten nicht mehr als
  Zahlungseingang. Zahlungen, denen die Bank nur einen Platzhalter als Kennung mitgibt,
  kommen alle an; bisher ging ab der zweiten jede ohne Hinweis verloren.
- Einstellverträge nennen den heute gültigen Preis, auch nach einer Wertsicherung. Hat sich
  der Preis geändert, liest der Kunde einen noch offenen Vertrag vor dem Annehmen neu.
  Angenommene Verträge bleiben, wie sie sind.
- Der Import liest „1.200“ bei Preisen als zwölfhundert und nimmt auch die Spalte
  „tarif_eur“ aus dem eigenen Export. Unklare Beträge lehnt er ab, statt zu raten.
- Negative Beträge stehen in CSV-Exporten als Zahl. Bisher machte die Tabellenkalkulation
  Text daraus und ließ sie in Summen weg.
- Durch eine bezahlte Rechnung erledigte Perioden einer Pauschale stehen als bezahlt da.
  Bisher zeigte die App „offen“ mit einem Regler, der nur eine Fehlermeldung brachte.
- Guthaben aus einem abgeschlossenen Steuerjahr hält neueres Guthaben nicht mehr auf.
- Zahlungserinnerungen, auch die automatischen, nennen den Betrag, der beim Senden offen ist. Ist die Rechnung
  inzwischen bezahlt, geht keine hinaus.
- Zusatzkosten mit einem Datum in der Zukunft zählen erst ab diesem Tag zum Saldo. Bereits
  verrechnete oder bezahlte zählen wie bisher sofort. „Guthaben anrechnen“ und die
  automatische Zuordnung einer Zahlung lassen sie bis dahin offen; von Hand auswählen lassen
  sie sich.
- Die Übersicht vergleicht das Vorjahr nach Kalendertagen, auch rund um Schaltjahre.
- Scheidet eine Anlage am 1. Juli aus, zählt für das Jahr die ganze Abschreibung statt der
  halben.
- Verrechnete laufende Zusatzkosten lassen sich keinem anderen Gefährt mehr zuordnen, und
  ein neues Ende verändert keine bereits teilweise bezahlte Periode mehr.
- Die Fußzeile steht auf jeder Seite einer Rechnung und überdruckt nichts mehr; die Liste
  der offenen Posten wiederholt ihren Kopf auf jeder Seite. Ein Emoji im Text verhindert
  kein PDF mehr, an seiner Stelle steht ein Ersatzzeichen.
- Mitteilungen über einen neuen Preis nennen das Euro-Zeichen nur einmal.

**Gefährte, Personen und Halle**

- Wird ein Gefährt im Formular auf „abgeholt“ oder „storniert“ gestellt, bekommt es ein
  Ende, falls keines eingetragen ist. Sein für „Kurz weg“ reservierter Platz wird frei, auch
  bei schon früher abgeholten.
- Beim Import braucht ein abgeholtes Gefährt sein Ende. Gehört eine E-Mail-Adresse mehreren
  Personen, muss auch der Name stimmen; bisher konnte das Gefährt bei der falschen Person
  landen.
- Ein Gefährt mit einer Kaution lässt sich keiner anderen Person mehr zuordnen, ein Tarif
  mit Serviceaufgaben nicht mehr löschen. Bisher gingen die Aufgaben still mit verloren.
- Unter den auslaufenden Verträgen und „Endet bald“ stehen keine abgeholten oder
  stornierten Gefährte mehr, im Kalender keine stornierten. Wird ein Gefährt während „Kurz
  weg“ abgeholt, entfällt seine Rückkehr. „Endet bald“ zählt ganze Tage.
- „Alle automatisch einstellen“ rechnet viel schneller: Wo die Seite bisher 5 bis 14
  Sekunden stillstand, ist es weniger als eine. Nur sehr große Hallen mit rund hundert
  Gefährten brauchen noch einige Sekunden.
- Im Grundriss-Editor nimmt ein gezogener Wandpunkt keine Bodenecken mehr mit, an denen er
  nur vorbeikommt. Ein ersetztes Symbol erscheint sofort, auch im offenen Plan.
- Suchfelder in Formularen, in der Halle und im Register finden Umlaute und „ß“ auch ohne
  sie. „Saisonwechsel“ bietet auch Gefährte ohne Kennzeichen und Bezeichnung an.
- Der Hallendienst sieht beim Öffnen von „Personen“ keine Fehlermeldung mehr und nichts,
  was mit Beträgen zu tun hat.
- Im Kundenportal steht, wenn alle Abholtermine belegt sind. Bisher bot es dann ein
  Wunschdatum an, das der Server ablehnte. Ein abgeschicktes Formular ist danach leer, und
  einen Termin wählt der Kunde immer selbst.

**Konten, Datenschutz und Betrieb**

- Konten, die Ausgaben oder Belege erfasst haben, lassen sich löschen; die Einträge bleiben
  unverändert. Ein gleichzeitig gesperrtes Konto wird durch Speichern im Formular nicht
  mehr entsperrt.
- Bricht die Verbindung zum Mailserver ab, nachdem eine Mail vollständig übertragen ist,
  wiederholt Parkrr sie nicht mehr von selbst. Sie steht als „Zustellung unklar“ in der
  Warteschlange, damit nichts doppelt ankommt. Bei einer Mahnung geht für diese Rechnung
  erst dann eine weitere hinaus, wenn Sie „Ist angekommen“ oder „Erneut senden“ wählen.
  Ebenso bei Mahnungen, die in einer zurückgespielten Sicherung noch nicht zugestellt
  waren: Bestätigt zählen sie ab diesem Tag, die Adresse bleibt unbekannt.
- Das Anonymisieren leert auch Betreff und Adressen in der Mail-Warteschlange, für früher
  anonymisierte Personen einmalig beim Update.
- Das Änderungsprotokoll zeigt die alten Werte einer Person, das Ein- und Ausschalten der
  Zwei-Faktor-Anmeldung, die Nummer eines Passkeys und wer Steuerunterlagen
  heruntergeladen hat.
- Eine liegen gebliebene Sicherungsdatei wird vor der nächsten Sicherung entfernt, nicht
  erst danach. Bisher konnte sie auf einem kleinen Datenträger jede weitere verhindern.
- Steuerpaket und „Jetzt sichern“ melden auch dann ein Ergebnis, wenn sie länger als 30
  Sekunden brauchen.
- `parkrr restore` bricht bei unbekannten Zusätzen ab, bevor es etwas ändert. Bisher wurde
  ein vertippter Schalter übergangen.
- Ein fertiges Backup, das nur nicht geprüft werden konnte, bleibt liegen, bis das nächste
  fertig ist. Reicht der Platz nicht für beide, wird es gelöscht und die Sicherung gleich
  noch einmal versucht. Das geplante S3-Backup hat jetzt seine eigene Zeit.
- Bricht der Download einer CSV-Liste, eines Belegs oder der Steuerunterlagen ab, steht er
  als unvollständig im Änderungsprotokoll.
- Speichern wird auch versucht, wenn der Browser sich für offline hält. Sperrt der Browser
  den lokalen Speicher, bleibt die Seite nicht mehr leer.
- Serverfehler stehen mit ihrer Ursache im Container-Log.
- Für Betreiber: Die Compose-Dateien reichen jetzt auch `PARKRR_ADMIN_PASSWORD_FORCE`,
  `PARKRR_BREACH_CHECK_FAIL_CLOSED` und `PARKRR_WEBAUTHN_SUSPEND_ON_CLONE` durch und
  begrenzen die Container-Logs auf 5 × 10 MB. Wer eine eigene Compose-Datei oder einen
  Portainer-Stack verwendet, trägt diese Zeilen selbst nach.

### Steuerjahr abschließen, Start und 2FA · 26. Dezember 2026

- Die Steuerseite nennt im Voraus bezahlte Perioden, deren Zahlung noch nicht gebucht ist
  und die deshalb in den Zahlen des Jahres fehlen. Solange es eine gibt, lässt sich das
  Jahr nicht abschließen; Parkrr bucht jede von selbst, sobald sie vorbei ist. Bisher ging
  das Abschließen trotzdem, und die Zahlung fehlte danach ohne Hinweis.
- In einem abgeschlossenen Steuerjahr lässt sich eine laufende Periode nicht mehr als ganz
  bezahlt markieren. Bisher ging das, und auch diese Zahlung fehlte dann ohne Hinweis.
- Eine Markierung „bezahlt“, deren Zahlung noch nicht gebucht ist, lässt sich nur noch
  zurücknehmen oder ersetzen, solange ihre Periode läuft und das Steuerjahr offen ist.
  Sonst lassen sich auch ihre Position und ihre Person nicht löschen. Bisher konnte die
  Zahlung dabei ohne Hinweis verloren gehen.
- Ist die Seite geladen, und der Server antwortet nicht auf ihre ersten Anfragen, steht das
  nach vier Sekunden da, auch im Kundenportal. Bisher blieb die Seite leer, im Portal bei
  den Platzhaltern. Kommt die Antwort doch noch, geht es von selbst weiter.
- „2FA einrichten“ bleibt bei einem falschen Code oder Passwort offen und behält den
  QR-Code. Bisher schloss jeder falsche Code den Dialog, und die Einrichtung begann mit
  einem neuen QR-Code von vorn. Ging nur die Antwort verloren, fragt die Seite nach dem
  Schließen beim Server nach, ob die 2FA an ist.
- Die einmalig gezeigten Backup-Codes gehen nicht mehr zu, bevor sie als gesichert
  bestätigt sind: nicht mit Enter, nicht mit einem zweiten Escape und nicht mit der
  Zurück-Geste am Telefon. Enter in einem Feld schließt auch „Überfällige erinnern“,
  „Saisonwechsel“ und den Dialog mit dem neuen Self-Service-Link nicht mehr.
- Zahlungstage, Rechnungs- und Fälligkeitsdaten und andere Kalendertage stehen in jeder
  Zeitzone richtig da. Westlich von Greenwich zeigte der Browser bisher vielerorts den Tag
  davor.

### Halle: Zurücknehmen, „Kurz weg“ und offene Dialoge · 25. Dezember 2026

- „Rückgängig“ und Strg+Z nehmen in der Halle Schritt für Schritt zurück, auch wenn
  einzeln und gemeinsam bewegte Gefährte aufeinander folgen oder dazwischen „Alle
  automatisch einstellen“ kam. Bisher blieb ein rasches zweites Strg+Z nach einer
  gemeinsamen Verschiebung ohne Wirkung und ohne Meldung, und bei langsamer Verbindung
  ging mitunter die frühere Änderung vor der späteren zurück. Es geht auch noch, wenn die
  Halle schon verlassen ist; eine Meldung sagt, ob es geklappt hat. Wer die Halle verlässt,
  während „Alle automatisch einstellen“ läuft, erfährt jetzt, wie viele Gefährte schon
  stehen, und kann auch das zurücknehmen; ebenso, wenn der Server dabei zehn Sekunden
  nicht antwortet. Der Knopf über der Liste bietet eine Änderung nicht mehr an, sobald der
  Plan zeigt, dass eines ihrer Gefährte seither geändert wurde.
- Ist der Server beim Zurücknehmen nicht zu erreichen, sagt die Meldung das und bietet
  „Rückgängig“ noch einmal an. Kommt nach einer Änderung der neue Plan nicht, steht das
  nach zehn Sekunden darüber, und der Hinweis mit „Rückgängig“ kommt trotzdem.
- Hat ein Gefährt andere Maße bekommen, während es „Kurz weg“ und sein Platz freigegeben
  war, kommt es nicht mehr mit den alten Maßen in den Plan zurück: Der Hinweis führt zum
  Einstellen. Der Knopf „Kurz weg“ steht nur noch dort, wo es auch geht.
- „Gefährt hier einstellen“ bei einem nummerierten Platz sagt, wenn das Gefährt inzwischen
  schon steht oder der Platz belegt ist. Bisher geschah dann nichts.
- „Maße“, „Abstand“ und die anderen Formulare der Halle schließen sich mit ihrer Seite und
  bleiben nicht mehr über der nächsten stehen. „Icons“ öffnet sofort und ist auch im hellen
  Design lesbar.
- Antwortet statt des Servers eine Webseite, etwa die Anmeldeseite eines WLANs, gilt das in
  der ganzen App nicht mehr als gespeichert: Das Formular bleibt offen und sagt, dass keine
  Verbindung besteht. Auch „Sofort herunterladen“, „Jetzt in S3 sichern“ und „Verbindung
  testen“ in der Datensicherung melden dann keinen Erfolg mehr.

### Geld richtig gebucht · 22. Dezember 2026

- Kontobuchungen mit langem Verwendungszweck lassen sich zuordnen, eine Kaution
  auch mit ausführlicher Begründung einbehalten.
- Deckt eine Pauschale alle Gefährte, bleibt das so, wenn im selben Dialog ein
  neues Gefährt dazukommt. Bisher galt sie danach nur noch für das neue.
- Eine Pauschale lässt sich nicht mehr über Monate legen, die für ein Gefährt
  schon fakturiert sind. Die Meldung nennt die Rechnung und den frühesten Beginn.
- Beginnt eine Pauschale erst später, bleiben die schon fakturierten Monate davor
  offen, bis die Rechnung bezahlt ist. Bisher verschwanden sie aus dem Saldo, und
  die bezahlte Rechnung erschien als Guthaben. Nie fakturierte Monate davor bleiben
  wie bisher frei: wer sie verrechnen will, stellt die Rechnung vor der Pauschale.
- Wird eine laufende Periode im Voraus ganz bezahlt, bucht Parkrr die Zahlung,
  sobald die Periode vorbei ist – mit dem Datum, an dem sie als bezahlt markiert
  wurde. Bisher fehlte sie in Zahlungen und Steuerjahr. Das gilt auch rückwirkend;
  Zahlungen in einem gesperrten Steuerjahr bleiben unangetastet.
- Eine Ruhezeit lässt sich auch bei alten Rechnungen (vor dem 4. August 2026) nicht
  mehr in schon abgerechnete Tage legen.

### Hallenansicht statt Planer · 22. Dezember 2026

- Die Hallenansicht ersetzt den bisherigen Planer; der Wechsel „Bisherige Ansicht“
  entfällt, gespeicherte Links öffnen die Hallenansicht. Der Grundriss wird im
  eigenen Editor als Entwurf bearbeitet und erst mit „Übernehmen“ für alle gültig.
- „Neu anordnen“ stellt die Gefährte einer Halle platzsparend um. „Rückgängig“ bleibt
  danach stehen und nimmt alles in einem Schritt zurück, auch die Gefährte, die dabei
  aus dem Plan kamen. Hat inzwischen jemand anderes umgestellt, ändert sich nichts.
- Mehrere Gefährte lassen sich zusammen wählen, verschieben und aus dem Plan nehmen.
- Ein Bauplan (Bild oder DXF) lässt sich im Grundriss-Editor als Unterlage
  hinterlegen; zu sehen ist er nur dort. Der Plan lässt sich als PNG, PDF, SVG und
  DXF ausgeben.
- Gefährte erscheinen wahlweise als Symbol, Foto oder Rechteck. Symbol, „braucht
  Strom“ und Maße lassen sich direkt am Plan ändern, die Maße auch schon beim
  Einstellen.
- Beim Einstellen steht der bisherige oder der Vorjahresplatz zuerst, wenn er frei ist.
- Eine Halle lässt sich auf der Garagenseite duplizieren. Das ersetzt die
  Wandvorlagen; gespeicherte Vorlagen bleiben in der Datenbank.
- Hat inzwischen jemand anderes ein Gefährt umgestellt, neu vermessen oder seinen
  Platz neu belegt, überschreibt der Plan das nicht mehr: Parkrr lehnt ab, sagt den
  Grund und lädt den Plan neu.
- Strg+Z wirkt auch in der Hallenansicht. Folgen mehrere Schritte rasch aufeinander,
  steht der Hinweis „Rückgängig“ zum neuesten gleich da; bisher wartete er, bis der
  vorige abgelaufen war. Eine anstehende Löschung und ein anderes Angebot, etwa
  „Im Plan platzieren“, wartet er weiterhin ab.
- Wer am Handy den Hinweis einer Löschung berührte, hielt sie manchmal für immer an:
  Der Eintrag blieb bestehen. Jetzt läuft die Zeit nach dem Loslassen weiter.
- Endet die Sitzung, bevor eine bestätigte Löschung ausgeführt ist, entfällt sie, und
  Parkrr sagt das. Bisher konnte sie unter der nächsten Anmeldung im selben Tab laufen.
  Auch eine Rückfrage, die noch offen steht, gilt nicht für die nächste Anmeldung.
- „Überfällige erinnern“ und „Saisonwechsel“ laufen nur noch einmal. Bisher wiederholte
  „Fertig“ alles: Jeder bekam sofort die nächste Mahnstufe, und Gefährte wurden doppelt
  eingestellt. Auch wer den Dialog anders schloss und wieder öffnete, bekam dieselbe
  Auswahl noch einmal; jetzt lädt die Liste danach neu. Wer heute schon erinnert ist, steht
  dort ohne Haken: Ein zweites Senden holt nur nach, was nicht ging.
- „Schließen“ und das X gehen in solchen Dialogen auch, wenn vorher ein Formular
  gespeichert wurde, und ebenso bei „Nicht importierte Zeilen“.
- Abholzeitfenster und Mail-Automatik lassen sich erst speichern, wenn sie geladen sind.
  Bisher überschrieb „Speichern“ sie nach einer Störung mit leeren Werten.
- Wer sein Passwort ändert oder sich neu anmeldet, während ein anderer Tab noch etwas
  lädt, bleibt in aller Regel angemeldet. Bisher beendete dieser Tab die neue Sitzung oft gleich.
- Eine neue Anmeldung beendet die Sitzung, die dieser Browser bis dahin hatte, auch auf dem
  Server. Bisher blieb sie dort gültig, bis sie ablief.
- „Abmelden“ sperrt die Seite sofort, nicht erst, wenn der Server geantwortet hat. Steht danach
  nicht fest, ob die Sitzung beendet ist, sagt das ein Streifen, bis man ihn wegklickt oder den
  Tab schließt.
- Antwortet die Datenbank kurz nicht, bleibt eine offene Seite stehen, und Parkrr sagt das.
  Bisher führte es zurück zur Anmeldung, und was dort getippt war, ging verloren.
- Meldet sich in einem anderen Tab desselben Browsers ein anderes Konto an, speichert und
  löscht die noch offene Seite nichts mehr; bisher lief das unter dem anderen Konto. Ein
  Streifen sagt, wer jetzt angemeldet ist, und ein offenes Formular behält seine Eingaben;
  nur eines mit roter Warnung schließt beim Absenden wie eine Rückfrage.
  „Abmelden“ beendet dort nicht mehr die Sitzung des anderen Kontos. Meldet sich ein anderes
  Konto im selben Tab an, beginnt es mit einer frisch geladenen Seite.
- Es entfallen die Wahl des Wandmaterials (gespeicherte Angaben bleiben), die Fläche
  je Raum und „Zuparken erlaubt“.

### Arbeit am Gefährt und unterwegs · 17. Dezember 2026

- In der Hallenansicht stehen die Platzvorschläge sofort da, sobald ein Gefährt
  bereitsteht; der Tipp auf „Platz vorschlagen“ davor entfällt.
- Löschen sagt vorher, was Sache ist: Die Rückfrage nennt beim Gefährt Kennzeichen
  und Person und zählt bei einer Person die Gefährte auf, die mitgehen. Steht dem
  Löschen etwas entgegen (Rechnung, Zahlung, Übergabeprotokoll), erscheint der
  Grund gleich – nicht erst, nachdem das Rückgängig-Fenster abgelaufen ist.
  Gelöscht wird nur, was die Rückfrage gezeigt hat: Kam inzwischen ein Gefährt
  dazu oder wechselte es die Person, lehnt Parkrr ab und bittet um einen neuen
  Versuch.
- Ein Formular mit Eingaben schließt nicht mehr wortlos: Escape, die Zurück-Geste,
  das ✕ und ein Tipp neben den Dialog fragen „Eingaben verwerfen?“. „Abbrechen“
  bleibt ein Tipp.
- Ist der Server nicht erreichbar, obwohl das Gerät „online“ meldet (Funkloch,
  Start aus dem Offline-Speicher), zeigt Parkrr das an und meldet beim Speichern
  die fehlende Verbindung in einem Satz; die Eingabe bleibt stehen. Der Hinweis
  verschwindet von selbst, sobald der Server wieder antwortet.
- Das Übergabeprotokoll lässt sich direkt von der Gefährtkarte und in der Hallenansicht
  am ausgewählten Gefährt anlegen, ohne erst die Detailseite zu öffnen.
  Es wird für die Person gespeichert, für die es geöffnet wurde; hat das Gefährt
  inzwischen die Person gewechselt, sagt Parkrr das, statt das Protokoll falsch
  abzulegen.

### Sicherheitsprüfung · 11. Dezember 2026

- Ein Passwortwechsel (eigener oder durch einen Admin), das Sperren eines Kontos,
  das Zurücksetzen der Zwei-Faktor-Anmeldung und „Andere Sitzungen abmelden“
  widerrufen jetzt auch das Kalender-Abo; es muss danach neu eingerichtet werden.
- Wer einen Benutzernamen kennt, kann dessen Konto nicht mehr durch Fehlversuche
  aussperren: ein Browser, in dem sich jemand schon angemeldet hat, behält seinen
  eigenen Zähler. IPv6-Adressen zählen je /64-Netz.
- Der Admin aus `PARKRR_ADMIN_USERNAME` lässt sich in der App nicht mehr herabstufen,
  umbenennen oder löschen (das hielt ohnehin nur bis zum nächsten Start) – sperren
  geht weiterhin.
- Anonymisieren erfasst auch archivierte Gefährte (Bezeichnung, Kennzeichen,
  Notizen, Fotos); Buchungen bleiben für die Aufbewahrungspflicht erhalten. Das
  angenommene Vertrags-PDF bleibt als Nachweis bestehen, und nur ein Admin kann es
  löschen.
  Ein Gefährt, das erst nach der Anonymisierung archiviert wird, verliert seine
  Kennzeichen dabei ebenso. Eine Person mit angenommenem Vertrag wird anonymisiert
  statt gelöscht (oder ein Admin löscht zuerst das Vertrags-PDF).
- Eine Wiederherstellung holt gelöschte oder anonymisierte Personen nicht mehr
  zurück, stellt Schutzregeln (Rechnungen, Zahlungen, Protokoll) wieder her, die eine
  manipulierte Sicherung verändert hätte, und schickt keine alten, noch wartenden
  E-Mails mehr; diese stehen als „fehlgeschlagen“ zur Prüfung bereit.
  Bricht eine Wiederherstellung über die Kommandozeile nach dem Einspielen ab,
  holt der nächste Start der Anwendung die Nacharbeiten nach, bevor sie Anfragen
  annimmt.
- Nebenkosten mit bezahlten Perioden lassen sich in Betrag und Zeitraum nicht mehr
  ändern (erst die Periode wieder offen stellen).
- Im Kundenportal gibt es je Person nur noch einen offenen Abholwunsch.
- Die Halle kann eine Ruhezeit, die vor heute begann, nicht mehr ganz entfernen; das
  macht ein Bearbeiter.
- CSV-, Protokoll- und Sicherungs-Downloads stehen jetzt im Änderungsprotokoll
  (eine Sicherung, sobald sie tatsächlich ausgeliefert wird).
- Betrieb: Wenn gesetzt, muss `PARKRR_METRICS_TOKEN` mindestens 32 Bytes lang sein,
  sonst startet Parkrr nicht. Neu ist `PARKRR_HTTP_BIND=127.0.0.1`, das den Port nur lokal öffnet
  (für einen Reverse-Proxy auf demselben Host). Mit
  `PARKRR_REQUIRE_RESTRICTED_DB_ROLE=true` startet Parkrr nicht, wenn die
  Anfragerolle Tabellen oder Funktionen besitzt.

### Hallenblick · Dezember 2026

- Die Übersicht ist auf breiten Bildschirmen zweispaltig: „Heute“ neben der
  Geldkarte mit „Offen gesamt“ und den größten offenen Salden (jeder mit seinem
  Anteil als Balken), darunter Kennzahlen und Belegung, Umsatz über die volle
  Breite.
- **Korrektur:** „Als bezahlt markiert“ zeigte die Summe aller erfassten Zahlungen,
  obwohl darunter „kein Zahlungseingang“ stand. Jetzt steht dort, wie viele aktive
  Gefährte als bezahlt markiert sind („4 von 10“).
- Der Umsatz erscheint als Säulen je Monat, der laufende Monat kupfern, Prognose und
  Reservierungen darauf gestapelt, das Vorjahr als kurze Marke. Zeiträume mit Umsatz
  stehen bei einer Lücke mit ihrer Summe in einer Klammer; die Zusatzkosten sind ein
  Streifen unter derselben Achse statt einer eigenen Karte.
- Der Status zeigt den aktiven Bestand als einen Balken; jeder Zähler öffnet die
  gefilterte Liste.
- Auf der Personenseite zeigt die Saldokarte, woraus der Saldo besteht: offene
  Rechnungen (die älteste zuerst, überfällige schraffiert) und der noch nicht
  verrechnete Rest, darunter die Rechnung Miete + Zusatzkosten − Eingegangen = Saldo.
  Rechnungen sind nach Jahr gruppiert.
- Die Gefährtseite führt mit den Kosten und zeigt die Miete je Monat samt Prognose
  bis Jahresende; die Monate ergeben genau „Aufgelaufen“. Die Maße stehen in einer
  eigenen Karte, ungemessene mit den Standardmaßen des Tarifs.
- Beim Öffnen einer Person, eines Gefährts oder einer Rechnung bleibt auf breiten
  Bildschirmen links eine kompakte, filterbare Liste ihrer Art stehen.
- Tarife nennen ihre Standardmaße; der Planer bekommt auf breiten Bildschirmen mehr Platz.
- Hallenminiaturen: Die Belegung zeigt je Halle ihren Grundriss mit den platzierten
  Gefährten; im Register, im Standort-Knopf der Gefährtkarten und auf der Gefährtseite
  ist der eigene Platz hervorgehoben.
- Jeder Tarif nennt, wie viele Gefährte gerade auf ihm stehen (reserviert und
  eingelagert).
- Über der Rechnungsliste steht der Stand aller Rechnungen als ein Balken
  (überfällig, offen, bezahlt) mit dem offenen Betrag; über den Zusatzkosten offen
  und bezahlt.
- Das Steuerjahr zeigt seine drei Zahlen als Rechnung: Einnahmen − Werbungskosten =
  Überschuss.
- Backup fasst Letztes Backup, Größe, Archivprüfung und Schema-Stand in einer Leiste
  zusammen; ein fehlgeschlagener Lauf steht dort auch in Worten.
- Stellplätze und die Seite eines Standorts zeigen jede Halle als dunklen Grundriss
  mit ihren Gefährten; der Kalender nutzt breite Bildschirme.

### Sicherheitsprüfung · November 2026

- Mails aus der Warteschlange gehen an die E-Mail-Adresse, die beim Versand gilt:
  wird eine Adresse korrigiert, während eine Rechnung noch wartet, erreicht sie
  nicht mehr das alte Postfach. Ohne hinterlegte Adresse wird nichts gesendet.
- Anonymisieren wartet, bis eine gerade laufende Mail an die Person hinaus ist,
  statt Erfolg zu melden, während sie noch versendet wird.
- Nach einem Restore gelten Kundenportal-Links und Kalender-Abos nur, wenn sie
  unmittelbar vor dem Restore galten — ein inzwischen widerrufener Link wird nicht
  wieder gültig. Nach einem unterbrochenen Restore oder einem Restore in eine leere
  Datenbank werden alle Links widerrufen und müssen neu verschickt werden.
- Ein Kundenwunsch oder eine Vertragsannahme im Portal, die in eine Anonymisierung
  oder einen Widerruf hineinläuft, legt nichts mehr an; eine während der Annahme
  gespeicherte neue Vertragsfassung führt zur Meldung „Vertrag wurde geändert".
- Ein Passkey, dessen Registrierung während eines Zwei-Faktor-Resets durch den
  Admin lief, wird nicht mehr gespeichert.
- Geldbewegungen (Nebenkosten, Kontoauszug-Import, bezahlt/offen, Wertsicherung,
  VPI) und ihr Protokolleintrag werden gemeinsam gespeichert; scheitert der
  Eintrag, wird auch die Änderung nicht übernommen.
- `/metrics` ist ohne `PARKRR_METRICS_TOKEN` jetzt auch ohne Compose-Datei aus;
  anonym nur noch mit ausdrücklichem `PARKRR_METRICS_REQUIRE_AUTH=false`.
- Kalender-Abos, Exporte, Berichte und Backups landen in keinem Browser- oder
  Offline-Cache mehr; das Web-Manifest wird mit korrektem Typ ausgeliefert, die
  Anmeldeseite hat einen Hauptbereich für Screenreader.
- Images tragen die Quell-Revision als Label; Release-Tags werden nur
  veröffentlicht, wenn ihr Commit auf dem Hauptzweig liegt.

### Review-Nachbesserungen · Oktober 2026

- Bestehende Buchungspreise bleiben bei Tarifänderungen erhalten; noch dynamisch
  tarifabhängige Altbuchungen lösen einen verständlichen Konflikt aus.
- Bereits erfasste Pauschalen-/Nebenkostenzahlungen werden bei Reset, Ersetzung
  oder Quellenlöschung nicht mehr gelöscht. Vorläufiger Konfliktschutz bis zum
  geprüften Storno-/Neubuchungsablauf; neue einzelne Zahlungen bleiben möglich.
- Steuer-ZIP einschließlich Belegen aus einem gemeinsamen lesenden Snapshot;
  begrenzter temporärer Belegspeicher statt offener DB-Verbindung beim Download.
- Optionaler, standardmäßig nur lesender Steuerbereich und nicht speichernde
  Vorschau für Jahresumsätze und einzelne Jahreswechsel-Fälle (2025/2026).
  Keine Pflicht zur Rechnungserstellung; kein automatischer Jahreskorrekturimport.

Stand des Verbesserungsprogramms „Parkrr-Hundert" (September 2026).

### Hinzugefügt
- **Vollständiges Steuerjahr für Vermietung und Verpachtung:** Einnahmen nach
  Zuflussdatum, korrigierbare Schalter-Daten, Steuerobjekte über den Hallen,
  unveränderliche Werbungskosten samt Belegen und Storno, wiederkehrende
  Ausgaben, Anlagenverzeichnis mit linearer AfA/Halbjahresregel sowie
  Überschuss und E1b-Vorschau je Objekt. Dazu kommen 15-Tage-Regel,
  Kleinunternehmer-Fortschritt, Jahresabschluss-Sperre und ein ZIP-Paket mit
  PDF, CSV-Dateien und sämtlichen Belegen für den Steuerberater.
- **Konto sperren statt löschen:** Benutzerkonten können deaktiviert werden;
  die Sperre wirkt sofort (auch auf laufende Sitzungen) und erhält die
  Urheberschaft auf Rechnungen, Zahlungen und Übergabeprotokollen.
- **Mahnwesen mit Stufen:** Zahlungserinnerung → 1. Mahnung → 2./letzte Mahnung,
  mit Gedächtnis („2× gemahnt, zuletzt …") an der Rechnung.
- **Offene-Posten-Liste als PDF** mit Stichtag, neben den CSV-Exporten.
- **CSV-Export für Rechnungen und Zusatzkosten** (Buchhaltung/Steuerberater).
- **Revisionssicherer Audit-Export:** JSONL mit SHA-256-Hashkette, prüfbar ohne
  Parkrr (Audit-Seite → „Revisionsexport").
- **Alarm bei Backup-Fehlschlag** per E-Mail (`PARKRR_ALERT_EMAIL`).
- **Mindest-Aufbewahrung für Backups** in Tagen, zusätzlich zur Anzahl
  (Backup-Reiter) — ein Boden, der Historie schützt.
- **2FA-Pflicht** (`PARKRR_REQUIRE_2FA`) und **Passkey-only-Modus**
  (`PARKRR_PASSKEY_ONLY`) als Betreiber-Schalter, Default aus.
- **Geschäftszeitzone** (`PARKRR_TIMEZONE`): „heute" und „dieser Monat" folgen
  dem Betrieb, nicht der Container-Uhr.
- **Standardmaße je Tarif** für den Garagenplaner: ungemessene Gefährte erben
  eine brauchbare erste Näherung; eigene Maße gewinnen immer.
- **Batch-Speichern im Garagenplaner:** Auto-Anordnen schreibt alle Plätze in
  einer Transaktion — keine halb angeordnete Halle mehr bei einem Abbruch.
- **Automatischer Rechnungslauf** (`PARKRR_AUTO_INVOICE_CRON`, Default aus):
  erstellt Rechnungen nach Zeitplan über denselben Pfad wie der Knopf; schon
  abgerechnete Perioden werden nie doppelt fakturiert.
- **`parkrr seed-demo`:** befüllt eine frische Datenbank mit erkennbaren
  Demo-Daten (idempotent; weigert sich auf einer benutzten Datenbank).
- **Storno-Dokumente nennen die stornierte Rechnungsnummer** (§11 UStG).
- **Portal-Briefkasten:** Kunden können Kontaktdaten-Änderungen und Abholtermine
  einreichen; der Betreiber übernimmt sie per Klick auf der Übersicht — das
  Portal selbst schreibt nie in Stammdaten.
- **Portal auf Englisch:** folgt der Browsersprache, umschaltbar, mit Gedächtnis.
- **Kalenderansicht:** Abholungen, Reservierungen, fällige Rechnungen und
  Abholwünsche im Monatsraster.
- **Bulk-Aktionen:** mehrere Gefährte gemeinsam als abgeholt markieren oder
  stornieren.
- **Datei-Anhänge** (PDF/JPEG/PNG) je Person und Gefährt, mit erzwungenem
  Download und Prüfung am Dateiinhalt.
- **Verlauf je Person** (alle Ereignisse in einem Strom) und
  **Belegungshistorie je Stellplatz** ("wer stand wann auf Platz 3?").
- **Titelbild & Fotoreihenfolge** für Gefährt-Fotos; der Planer zeigt das
  Titelbild.
- **E2E-Tests für Login, 2FA und Passkey** (echter TOTP, virtueller
  WebAuthn-Authenticator).
- **Betreiber-Handbuch** (docs/betreiber-handbuch.md).

### Geändert
- **PDFs (Rechnung, Übergabeprotokoll, Berichte) mit eingebetteter
  Unicode-Schrift:** Kundennamen wie „Łukasz" oder „Nováková" stehen jetzt
  richtig auf den Belegen.
- **DSGVO-Anonymisierung reicht bis zur Unterschrift** im Übergabeprotokoll;
  der Beleg selbst bleibt als Beleg erhalten.
- **Abgeschnittene Listen sagen es:** zeigt der Server nur die ersten 1000
  Einträge, steht das jetzt über der Liste, statt vollständig auszusehen.
- Schnelle Routenwechsel können die neue Seite nicht mehr mit dem Ergebnis der
  alten überschreiben (Render-Wettlauf behoben).
- Formulardialoge behalten bei einem Fehler die Eingaben, statt zu schließen
  (u. a. S3-Wiederherstellung, Recovery-Codes).
- Die Symbol-Knöpfe (✕, 🗑, ⟳, ⭳) sind echte Icons statt Emojis — einheitlich
  auf allen Plattformen und für Screenreader benannt.

### Behoben (Mehr-Augen-Durchsicht des Programms)

Eine Durchsicht über alle 41 Programm-Commits, aus elf unabhängigen Blickwinkeln,
hat die folgenden Fehler gefunden. Jeder wurde am Code nachgeprüft, bevor er
angefasst wurde.

- **Aussperr-Sperre beim Sperren von Konten:** Der Schutz vor „null Admins"
  zählte auch bereits gesperrte Admins mit. Damit ließ sich ein Konto nach dem
  anderen sperren, bis sich niemand mehr anmelden konnte — und das Entsperren
  liegt selbst hinter der Admin-Rolle. Gezählt werden jetzt nur anmeldbare
  Admins; der erzwungene Bootstrap-Lauf
  (`PARKRR_ADMIN_PASSWORD_FORCE`) hebt zusätzlich eine Sperre auf und ist damit
  der dokumentierte Notausgang.
- **Kundenwunsch konnte eine DSGVO-Löschung rückgängig machen:** Ein vor der
  Löschung eingereichter Kontaktdaten-Wunsch schrieb beim „Übernehmen" E-Mail,
  Telefon und Anschrift wieder auf die anonymisierte Person. Wird jetzt
  abgelehnt (ablehnen/erledigen bleibt möglich).
- **Die Löschung erreicht jetzt alle Nebentabellen:** Portal-Wünsche (die
  gewünschte neue Anschrift stand dort im Klartext), Datei-Anhänge, das
  Versandprotokoll und die Stellplatz-Historie (Kennzeichen + Personenbezug)
  blieben unberührt — drei davon hängen an keinem Fremdschlüssel und überlebten
  auch ein echtes Löschen.
- **Passkey-Anmeldung ignorierte die Konto-Sperre:** Ein gesperrtes Konto konnte
  sich per Passkey anmelden und bekam eine neue Sitzung samt „angemeldet"-Eintrag
  im Protokoll.
- **Automatischer Rechnungslauf hielt bei EINEM lückenhaften Datensatz an:** Eine
  fehlende Empfängeranschrift (ab 400 € Pflicht) galt als betriebsweiter Mangel
  und brach den ganzen Lauf ab — alle nachfolgenden Personen blieben unfakturiert,
  Nacht für Nacht, ohne Hinweis in der Zusammenfassung. Verkäufer- und
  Empfängermängel werden jetzt unterschieden; die Zusammenfassung nennt
  übersprungene Personen und einen Abbruch ausdrücklich.
- **Ein Programmfehler im Rechnungslauf konnte den Dienst beenden:** Der Lauf
  umging die Absturzsicherung, die bei jedem normalen Aufruf greift.
- **Planer: Torhöhe und Traglast wurden nach dem Ablegen nicht mehr geprüft.**
  Tarif-Standardmaße galten nur in der Ablageleiste; auf einem Platz meldete
  dasselbe Gefährt keine Maße, und die Warnung blieb still.
- **Planer: Fläche und Raumangaben blieben nach Wandänderungen und Rückgängig
  stehen** (auch im Export) — bis zufällig eine andere Aktion neu rechnete.
- **Ein neu hochgeladenes Foto verdrängte das gewählte Titelbild.**
- **Mehrfachauswahl: der Zähler blieb bei „0 ausgewählt"**, obwohl die Auswahl
  griff — eine Massenaktion ohne prüfbare Zahl.
- **Kalender: die Ebene „Fällige Rechnung" konnte nur Vergangenes zeigen** und war
  in jedem künftigen Monat garantiert leer.
- **Revisionsexport brach bei großem Protokoll still nach zehn Sekunden ab** —
  mit bereits gesendetem Status 200.
- **Widerrufene Portal-Links verschwanden binnen einer Stunde** statt der
  zugesagten 30 Tage; der Betreiber sah nicht mehr, dass je einer bestand.
- **500er-Fehler wurden ohne Ursache protokolliert:** elf Stellen reichten die
  falsche Fehlervariable weiter. Ein Quelltext-Test verhindert den Rückfall.
- **Diagramme: Tastatur-Ansage und Datentabelle kamen bei Screenreadern nie an**
  (beide lagen innerhalb einer als Bild ausgezeichneten Hülle).
- **Escape wirkte nach einem Planer-Dialog sitzungsweit nicht mehr**, wenn der
  Dialog durch einen Seitenwechsel verschwand.
- **Abmelden räumt die Ansichtszustände auf:** der nächste Anmeldende am selben
  Rechner sah sonst die Suchbegriffe und Filter des vorigen.
- **Das Versandprotokoll nennt die tatsächlich angeschriebenen Adressen**, nicht
  die Rohliste (unparsbare werden vom Versand verworfen).
- **Personen-Verlauf zeigte Datumsangaben um einen Tag versetzt**, sobald eine
  Geschäftszeitzone gesetzt ist.
- **Audit-Suche:** `%` und `_` wirkten als Jokerzeichen; eine Ein-Zeichen-Eingabe
  lieferte das gesamte Protokoll als „Treffer".
- **Portal-Briefkasten:** der Deckel gegen Spam ließ sich durch gleichzeitige
  Einreichungen umgehen.
- **„Protokoll löschen"** wurde Bearbeitern angeboten, obwohl nur Admins es
  dürfen (Fehlschlag erst nach dem Rückgängig-Fenster).
- Kleinere Korrekturen: Kunden- und Betreiberansicht nennen denselben Zustand
  jetzt gleich („eingelagert"), das Portal-Wunsch-Protokoll zeigt wieder Werte
  statt „leer → leer", PDF-Schriften werden einmal statt je Dokument geladen, und
  der Portal-Kennzahlenpfad lädt nicht mehr die Abgleichsdaten aller Kunden.

### Behoben (zweite Durchsicht)

- **Der automatische Rechnungslauf überlebt einen Neustart mittendrin:** Der Lauf
  merkte sich „erledigt", bevor er begann. Ein Update, ein Reboot oder ein
  Speicherengpass in genau dieser Minute ließ den Rest des Laufs ersatzlos
  ausfallen — bis zum nächsten Termin, also je nach Zeitplan einen Monat lang,
  ohne Eintrag und ohne Alarm. Der Merker wird jetzt erst nach dem Lauf gesetzt;
  eine Wiederholung kostet nichts, weil abgerechnete Perioden gesperrt bleiben.
- **Ein Lauf, der an der Zeitgrenze abbricht, sagt das jetzt auch:** Bisher las
  sich die Zusammenfassung wie ein geglückter Lauf, während Hunderte Personen
  unfakturiert blieben.
- **Mahnen blockiert die Anwendung nicht mehr:** Der Mahnvorgang belegte während
  der E-Mail-Zustellung eine Datenbankverbindung und forderte für den
  Protokolleintrag noch eine zweite an. Bei mehreren gleichzeitigen Mahnungen und
  einem trägen Mailserver stand die ganze Anwendung. Außerdem geht eine versandte
  Mahnung nicht mehr verloren, wenn der Browser währenddessen geschlossen wird —
  sonst bekam der Kunde dieselbe Stufe ein zweites Mal.
- **Die Mahnstufe auf der Rechnungsseite stimmt nach dem Senden:** Ein zweiter
  Klick fragte weiter nach der „Zahlungserinnerung", während tatsächlich die
  1. Mahnung hinausging.
- **Filter überleben eine Massenaktion:** Status-, Personen- und Archivfilter der
  Gefährteliste wurden bei jedem Neuaufbau der Seite zurückgesetzt — auch direkt
  nach einer Massenaktion, was die fehlgeschlagenen Zeilen wieder aus der Auswahl
  warf. Und ein Tastendruck im Suchfeld löscht die Mehrfachauswahl nicht mehr.
- **Zu große Dateien sagen jetzt, dass sie zu groß sind,** statt „HTTP 413": die
  Größenschranke antwortet im Klartext, und die Anhang-Auswahl prüft schon vor
  dem Hochladen. **Achtung, echte Einschränkung:** die Obergrenze für einen
  Anhang liegt damit bei **8 MB statt bisher 10** — die 10 waren ohnehin nie
  erreichbar, weil der allgemeine Deckel für eine Anfrage darunter lag und ein
  größerer Anhang schon vorher unverständlich abgewiesen wurde. Ein Scan
  zwischen 8 und 10 MB muss künftig verkleinert werden.
- **Widerrufene Portal-Links bleiben als „widerrufen" sichtbar** — das Ausstellen
  eines neuen Links für irgendwen löschte zuvor die widerrufenen Zeilen aller
  Personen.
- **Der Start bricht nicht mehr an Zeilenenden ab:** Die Prüfsumme der
  Migrationen rechnet zeilenenden-unabhängig und hebt eine alt aufgezeichnete
  Summe einmalig an, statt sie bei jedem Start neu zu schreiben.
- **Die Löschung einer Person trifft im Mail-Protokoll genau ihre Adresse.**
  Zuvor wurde als Textmuster gesucht: eine Person mit der Adresse „%@%" — im
  Portal selbst wünschbar — hätte beim Löschen die Empfängerspalte des GANZEN
  Protokolls geleert, und fremde Zeilen mit ähnlicher Adresse wurden mit
  anonymisiert. Umgekehrt bleibt eine Adresse mit Leerraum jetzt nicht mehr
  stehen, während die Person als gelöscht gemeldet wurde.
- **Eine versandte Mahnung, die nicht festgehalten werden kann, wird gemeldet.**
  Bisher meldete die Oberfläche Erfolg, während die Stufe ungezählt blieb — der
  nächste Klick schickte dieselbe Stufe ein zweites Mal. Jetzt sagt die Meldung,
  dass die Mail draußen ist, und warnt ausdrücklich vor dem zweiten Klick.
- **Parkfläche, Raum-m² und Frei/Belegt stimmen nach jeder Planänderung.** Nach
  dem Verschieben an eine Wand oder dem Löschen von Wänden mit dem Auswahlrahmen
  zeigten die Kennzahlen und der SVG-/PDF-Export weiter den vorherigen Stand.
- **Die Neustart-Warnung der Betriebsüberwachung kann erstmals auslösen:** die
  Prozess-Kennzahlen, auf die die mitgelieferte Alarmregel sich stützt, wurden
  bisher gar nicht ausgeliefert — eine stille Lücke, die wie „alles ruhig" aussah.
- **Eine einmalige Wartungsaufgabe kann sich nicht mehr selbst dauerhaft
  blockieren.** Beim Lösen ihrer Sperre wurde bisher nur ein Fehler beachtet, nicht
  aber die Antwort „Sperre gar nicht gehalten"; die Verbindung ging danach samt
  Sperre in den Pool zurück und jeder weitere Anlauf meldete bis zu einer Stunde
  lang „läuft bereits". Dieselbe Behandlung wie beim Mahnen.
- **Die Belegungshistorie kennt jetzt auch die Gefährte, die beim Update schon
  auf einem Platz standen.** Die Historie wird von einer Änderungsüberwachung
  gefüllt; wer im Moment ihrer Einführung bereits stand, hatte nie eine Änderung
  ausgelöst und fehlte deshalb — der Platz galt als frei, und die erste
  Umplatzierung hinterließ keine Vorgeschichte. Übernommen wird „ab hier
  nachweislich belegt": der wahre Beginn wurde nie aufgezeichnet.
- **Die Löschung einer Person erreicht jetzt auch das Mahn-Protokoll.** Die
  Anonymisierung reichte bis ins E-Mail-Protokoll, hörte aber genau davor auf, wo
  die Adresse ein zweites Mal steht: in den versendeten Mahnungen. Sie blieb dort
  dauerhaft lesbar. Stufe und Zeitpunkt bleiben als Nachweis stehen, nur die
  Adresse verschwindet.
- **Das E-Mail-Versandprotokoll sagt jetzt, wenn es mehr Einträge gibt als es
  zeigt.** Angezeigt wurden immer nur die neuesten 200 — ohne Blätterung und ohne
  Hinweis, während das Handbuch „jeder Versuch" verspricht. Wer den ältesten
  Fehlversuch suchte, sah unsichtbar ein Ende.
- **Ein vorübergehend unlesbarer Merker kostet keine Fakturierungsperiode mehr.**
  Der automatische Rechnungslauf las ihn einmal beim Start und übersetzte einen
  Lesefehler in „jetzt" — eine Störung beim Hochfahren (Datenbank noch nicht
  oben) verschob den nächsten Termin damit lautlos um eine ganze Periode. Jetzt
  wird je Takt gelesen; ein Fehler lässt den Takt aus, und sobald die Datenbank
  antwortet, wird die versäumte Periode nachgeholt. Bleibt der Merker eine
  Viertelstunde unlesbar, steht das als Fehler im Protokoll statt als einzelne
  Warnung von vorhin.
- **Eine unter dem laufenden Betrieb zurückgespielte Sicherung startet keinen
  Rechnungslauf mehr.** Der eingespielte, ältere Merker gilt nicht mehr gegen den
  Stand im Speicher. **Unverändert gilt:** in Test- und Kopier-Umgebungen
  `PARKRR_AUTO_INVOICE_CRON` leer lassen.
- **Ein kaputter Upload heißt nicht mehr „zu groß".** Jeder Fehler beim Einlesen
  eines Datei-Uploads — fehlender Rahmen, abgebrochene Übertragung — wurde als
  „Datei ist zu groß" gemeldet, auf allen fünf Upload-Wegen (Anhänge, Fotos,
  CSV-Import, Planer-Symbole). Jetzt sagt nur eine wirklich zu große Datei „zu
  groß"; alles andere bekommt eine zutreffende Meldung.
- **Der CSV-Export ist jetzt durchgehend deutsch formatiert:** USt-Prozent und
  Menge kamen mit Punkt-Dezimalen („20.00"), die ein deutsches Excel nicht als
  Zahl liest — alle übrigen Zahlenspalten hatten längst das Komma.
- **Der Wechsel in den Garagenplaner wird Screenreadern jetzt angesagt.** Jede
  andere Ansicht meldete den Routenwechsel über die Live-Region; der Planer baut
  seine eigene Kopfleiste und blieb stumm.
- **Rücksicherung und Unterschrift nennen jetzt erreichbare Grenzen.** Beide
  versprachen eine Größe, die nie durchging: bei der Rücksicherung lag die eigene
  Grenze exakt auf dem allgemeinen Deckel für eine Anfrage, sodass der Umschlag
  der Übertragung immer darüber lag — die hilfreiche Meldung („dafür bitte die
  Kommandozeile, `parkrr restore`") wurde nie erreicht. Bei der Unterschrift
  scheiterte ein großes Bild am JSON-Leser mit einem Syntaxfehler, statt
  „Signatur zu groß" zu melden. **Achtung, echte Einschränkung:** die
  Rücksicherung über den Browser liegt jetzt bei **8 MB statt nominell 9** —
  größere Sicherungen gehen weiterhin über die Kommandozeile.

### Behoben (Audit 24. 09. 2026)
- **„Bezahlt" deckt keine Zukunft mehr ab:** Ein bezahltes Gefährt und eine
  bezahlte Nebenkosten-Position wurden danach nie wieder abgerechnet. Jetzt gilt
  „bezahlt" nur bis zum Buchungstag bzw. für abgeschlossene Perioden; spätere
  Miete und Nebenkosten erscheinen wieder auf Rechnungen und im Rechnungslauf.
- **Zusatzkosten-Schalter blockiert keine Rechnungen mehr:** Eine Position auf
  einer offenen Rechnung oder mit echter Zahlung lässt sich nicht mehr umschalten
  (Hinweis statt Fehler); der Rechnungslauf meldet solche Konflikte als Fehler.
- **Keine Doppelbuchung bei Wackel-Netz:** „Rechnung bezahlen" und neue
  Zusatzkosten/Nebenkosten werden bei erneutem Speichern nicht doppelt angelegt.
- **Leistungszeitraum** auf Rechnungen endet am letzten tatsächlich abgerechneten
  Tag (nicht mehr am Ausstellungsdatum).
- **Gleichzeitiges Abrechnen und Bezahlen** derselben Periode ist ausgeschlossen;
  Storno und Zahlungsumkehr zur selben Zeit liefern „bitte erneut versuchen"
  statt eines Serverfehlers.
- **Rücksicherung älterer Backups** legt die App nicht mehr lahm: die Datenbank
  wird vollständig durch den Backup-Stand ersetzt.
- **Backups mit mehreren Instanzen:** ein bereits laufendes Backup wird
  übersprungen statt als Fehler gemeldet; Instanzen löschen sich keine
  Zwischendateien mehr.
- **Wiederherstellung wartet nicht mehr** bis zu 30 Minuten auf ein laufendes
  Backup — es wird abgebrochen.
- **Die nächtliche Prüfung schreibt keinen unverschlüsselten Datenbank-Dump mehr.**
- **2FA-Codes lassen sich nicht mehr durchprobieren:** Nach 5 Fehlversuchen
  sperrt der zweite Faktor zunehmend länger (1 Min … 24 h); ein Admin-Reset hebt
  die Sperre auf.
- **Passwortwechsel und Admin-Reset** können sich nicht mehr gegenseitig
  aushebeln; nach einem 2FA-Reset bleibt keine Sitzung eines Angreifers übrig.
- **Übergabeprotokolle und Anhänge** gehören der Person, die sie beim Anlegen
  besaß — nach einem Halterwechsel sieht der neue Halter im Portal nichts mehr
  vom alten; Anonymisieren trifft die richtige Person.
- **Anonymisieren entfernt alle bekannten E-Mail-Adressen** der Person auch aus
  dem Mail-Protokoll; neue Fehlermeldungen enthalten keine Adressen mehr.
- **Audit-Export** großer Protokolle bricht nicht mehr nach 30 s ab.
- **Sitzung abgelaufen:** Speichern führt direkt zur Anmeldung („Sitzung
  abgelaufen") statt in eine Fehlerschleife; der Garagenplaner hört dann auf,
  im Hintergrund zu speichern, und verliert keine Verschiebung mehr.

### Betrieb: Hinweise zum Deploy dieses Stands
- **Migrationen 075–077 laufen beim Start einmalig:**
  - 075: Benutzernamen, die sich nur in Groß-/Kleinschreibung unterscheiden,
    werden umbenannt (`name-dup<ID>`, ältestes Konto behält den Namen; im
    Audit-Log vermerkt). Betroffene melden sich mit dem neuen Namen an.
  - 076: bestehende Übergabeprotokolle und Fahrzeug-Anhänge werden dem
    *aktuellen* Halter zugeordnet. Halterwechsel sind danach gesperrt, sobald
    ein Protokoll oder Anhang existiert.
  - 077: bisher „bezahlte" Gefährte/Nebenkosten gelten bis zur letzten
    abgeschlossenen Periode als bezahlt; alles danach wird wieder fällig. Der
    **erste Rechnungslauf danach kann Monate nachholen**, die bisher still
    übergangen wurden.
- **Backup-Zwischendateien** liegen jetzt unter `<PARKRR_BACKUP_DIR>/.tmp`
  (Default `/backups/.tmp`); dort etwa die doppelte Archivgröße frei halten.
  `PARKRR_BACKUP_DIR` muss auch bei reinem S3-Betrieb auf ein beschreibbares
  Volume zeigen.
- **Volume-Backups** heißen jetzt `parkrr-<Zeitstempel>-<Zufall>.dump.enc`.
- **Alte Backup-Formate** über 64 MiB lassen sich nur noch per `parkrr restore`
  (CLI) wiederherstellen.
- **IPv6-Rate-Limit** gilt pro /64-Netz; nur ein Audit-Export gleichzeitig.

### Entfernt
- Die seit Migration 012 tote Alt-Tabelle `flatrate_paid_years`; noch vorhandene
  historische Zeilen werden beim Update automatisch ins Änderungsprotokoll
  archiviert.

### Betrieb
- Neue optionale Umgebungsvariablen: `PARKRR_ALERT_EMAIL`, `PARKRR_TIMEZONE`,
  `PARKRR_REQUIRE_2FA`, `PARKRR_PASSKEY_ONLY` — alle Default aus/leer, ohne sie
  ändert sich nichts. Details in der README (Configuration).
- Abgelaufene Portal-Links und Passkey-Zeremonien werden jetzt stündlich
  aufgeräumt, nicht mehr nur beiläufig.
- Backups: fehlgeschlagene geplante Läufe können alarmieren (s. o.); die
  Aufbewahrung kann eine Mindest-Historie in Tagen garantieren.
