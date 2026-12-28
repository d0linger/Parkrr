// Package usermsg turns the messages of the server into German for the page. The code and
// its log speak English; what a handler refuses or cannot do is shown to people who do not.
package usermsg

import (
	"regexp"
	"strings"
)

// German returns msg as the page shows it. Codes (reauth_required) and what is German already
// stay as they are. A test keeps the table complete: a new English text fails it.
func German(msg string) string {
	if s, ok := messages[msg]; ok {
		return s
	}
	if m := aboutField.FindStringSubmatch(msg); m != nil {
		if name, ok := fields[m[1]]; ok {
			return name + ": " + faults[m[2]]
		}
	}
	// An error of the archive check carries its cause, in English and of no use on the page.
	for _, p := range archiveFaults {
		if strings.HasPrefix(msg, p.english) {
			return p.german
		}
	}
	return msg
}

// aboutField matches what a check says about one field of a request.
var aboutField = regexp.MustCompile(`^([A-Za-z_]+(?: [a-z]+)?) (is too long|is required|is out of range|must be YYYY-MM-DD|must be greater than (?:0|zero)|must not be negative)$`)

var faults = map[string]string{
	"is too long":               "Die Eingabe ist zu lang",
	"is required":               "Bitte ausfüllen",
	"is out of range":           "Der Wert liegt außerhalb des erlaubten Bereichs",
	"must be YYYY-MM-DD":        "Bitte ein gültiges Datum eingeben",
	"must be greater than 0":    "Der Wert muss größer als 0 sein",
	"must be greater than zero": "Der Wert muss größer als 0 sein",
	"must not be negative":      "Der Wert darf nicht negativ sein",
}

var fields = map[string]string{
	"action":         "Aktion",
	"amount":         "Betrag",
	"bic":            "BIC",
	"booked_on":      "Buchungsdatum",
	"charged_on":     "Datum",
	"content":        "Inhalt",
	"cost_override":  "Preis",
	"date":           "Datum",
	"days":           "Tage",
	"description":    "Beschreibung",
	"done_on":        "Erledigt am",
	"due_until":      "Fällig bis",
	"end_date":       "Ende",
	"entity":         "Bereich",
	"footer_note":    "Fußzeile",
	"from":           "Von",
	"handle":         "Kennung",
	"iban":           "IBAN",
	"ids":            "Auswahl",
	"invoice_prefix": "Rechnungspräfix",
	"issued_on":      "Ausgegeben am",
	"label":          "Bezeichnung",
	"license_plate":  "Kennzeichen",
	"message":        "Meldung",
	"month":          "Monat",
	"name":           "Name",
	"note":           "Notiz",
	"notes":          "Notizen",
	"paid_on":        "Zahlungsdatum",
	"parameter":      "Suche",
	"period_key":     "Periode",
	"person_id":      "Person",
	"quantity":       "Menge",
	"rate":           "Preis",
	"reserved_from":  "Reserviert ab",
	"reserved_until": "Reserviert bis",
	"returned_on":    "Zurückgegeben am",
	"search query":   "Suche",
	"seller_address": "Anschrift",
	"seller_name":    "Name des Betriebs",
	"seller_uid":     "UID-Nummer",
	"start_date":     "Beginn",
	"to":             "Bis",
	"until":          "Bis",
	"vehicle_id":     "Gefährt",
}

// An archive that does not open: damaged, foreign, or the wrong key.
var archiveFaults = []struct{ english, german string }{
	{"decrypt failed (wrong key or corrupt file)", "Die Sicherung lässt sich nicht entschlüsseln: Der Schlüssel ist falsch oder die Datei beschädigt"},
	{"not a Parkrr backup archive, or the backup key does not match", "Das ist keine Parkrr-Sicherung, oder der Schlüssel passt nicht"},
	{"not a valid pg_dump archive", "Die Datei enthält keine lesbare Datenbanksicherung"},
	{"legacy (v1/v2) backup is larger than", "Diese Sicherung hat ein altes Format und ist zu groß, um sie im Browser zu prüfen. Bitte über die Befehlszeile wiederherstellen"},
	{"backup file is too short or corrupt", archiveDamaged},
	{"backup stream ", archiveDamaged},
	{"backup frame ", archiveDamaged},
	{"invalid backup ", archiveDamaged},
	{"invalid streaming backup header", archiveDamaged},
}

const archiveDamaged = "Die Sicherungsdatei ist unvollständig oder beschädigt"

const (
	reload   = " Bitte die Seite neu laden."
	notRead  = "Der Server konnte die Anfrage nicht lesen." + reload
	notNow   = "Die Daten konnten nicht geladen werden"
	noBackup = "Die Sicherung konnte nicht gelesen werden"
)
