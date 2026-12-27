package handlers

import (
	"bytes"
	"context"
	"encoding/csv"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CSV export for accounting/backups. Written with a semicolon delimiter and a
// UTF-8 BOM so German Excel/LibreOffice open it with correct columns and umlauts;
// amounts use a decimal comma so they re-import as numbers.

func csvMoney(v float64) string {
	return strings.Replace(strconv.FormatFloat(v, 'f', 2, 64), ".", ",", 1)
}

func csvDate(t time.Time) string { return t.Format("2006-01-02") }

func csvDateP(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.Format("2006-01-02")
}

// csvNegative is a negative amount as csvMoney writes it: a number, never a formula.
var csvNegative = regexp.MustCompile(`^-\d+,\d{2}$`)

// csvSafe neutralizes spreadsheet formula injection (CWE-1236): a cell whose
// first byte is a formula trigger (= + - @ | %) or a control char (TAB/CR) is
// prefixed with a single apostrophe, which Excel/LibreOffice render as a text
// literal. A leading apostrophe is itself doubled, so a literal value such as
// "'|calc" survives the round-trip (import can't otherwise tell that apostrophe
// from an export-added guard). Parkrr's own CSV import strips this guard again
// (see csvUnguard) so an exported file re-imports losslessly. A negative amount stays
// a number: as text, a spreadsheet leaves it out of every sum.
func csvSafe(s string) string {
	if s == "" || csvNegative.MatchString(s) {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r', '|', '%', '\'':
		return "'" + s
	}
	return s
}

// ExportCSV streams one dataset as CSV. The entity is a path value:
// outstanding | payments | persons | vehicles. Read-only (any authenticated
// user), since it only re-serves data the caller can already see in the UI.
func (h *Handler) ExportCSV(w http.ResponseWriter, r *http.Request) {
	entity := r.PathValue("entity")
	if !validNameLength(entity) {
		writeError(w, http.StatusBadRequest, "entity is too long")
		return
	}
	var name string
	var header []string
	var rows [][]string

	switch entity {
	case "outstanding":
		name = "offene-posten"
		header = []string{"person_id", "name", "offen_eur"}
		bal, err := h.outstandingByPerson(r, 0) // map[personID]outstanding, names not included
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		names, err := h.personNames(r)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		type ob struct {
			pid  int64
			name string
			amt  float64
		}
		var obs []ob
		for pid, amt := range bal {
			if amt > 0.005 { // only genuinely open balances
				obs = append(obs, ob{pid, names[pid], amt})
			}
		}
		// Most-owed first: a dunning-ready order.
		sort.Slice(obs, func(i, j int) bool { return obs[i].amt > obs[j].amt })
		for _, o := range obs {
			rows = append(rows, []string{strconv.FormatInt(o.pid, 10), o.name, csvMoney(o.amt)})
		}

	case "payments":
		// ?year= limits the export to one calendar year (by payment date).
		name = "zahlungen"
		if y := parseYearParam(r, 0); y != 0 {
			name += "-" + strconv.Itoa(y)
		}
		header = []string{"datum", "person", "betrag_eur", "methode", "gefaehrt_id", "storniert", "notiz"}
		rr, err := h.Pool.Query(r.Context(),
			`SELECT p.paid_on, per.first_name, per.last_name, p.amount, p.method, p.vehicle_id, p.reversed, p.note
			   FROM payments p JOIN persons per ON per.id = p.person_id
			  WHERE $1 = 0 OR extract(year FROM p.paid_on) = $1
			  ORDER BY p.paid_on DESC, p.id DESC`, parseYearParam(r, 0))
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var paidOn time.Time
			var fn, ln, method, note string
			var amount float64
			var vid *int64
			var reversed bool
			if err := rr.Scan(&paidOn, &fn, &ln, &amount, &method, &vid, &reversed, &note); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			veh := ""
			if vid != nil {
				veh = strconv.FormatInt(*vid, 10)
			}
			rows = append(rows, []string{
				csvDate(paidOn), strings.TrimSpace(fn + " " + ln), csvMoney(amount),
				method, veh, boolJaNein(reversed), note,
			})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	case "persons":
		name = "personen"
		header = []string{"id", "vorname", "nachname", "email", "telefon", "adresse", "notiz"}
		rr, err := h.Pool.Query(r.Context(),
			`SELECT id, first_name, last_name, email, phone, address, notes FROM persons ORDER BY last_name, first_name`)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var id int64
			var fn, ln, email, phone, addr, notes string
			if err := rr.Scan(&id, &fn, &ln, &email, &phone, &addr, &notes); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			rows = append(rows, []string{strconv.FormatInt(id, 10), fn, ln, email, phone, addr, notes})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	case "vehicles":
		name = "gefaehrte"
		header = []string{"id", "bezeichnung", "kennzeichen", "kategorie", "person", "status", "abrechnung", "tarif_eur", "beginn", "ende", "archiviert"}
		rr, err := h.Pool.Query(r.Context(),
			`SELECT v.id, v.label, v.license_plate, c.name, per.first_name, per.last_name,
			        v.status, v.billing_period, v.rate, v.start_date, v.end_date, v.archived
			   FROM vehicles v
			   JOIN persons per ON per.id = v.person_id
			   JOIN categories c ON c.id = v.category_id
			  ORDER BY per.last_name, v.label`)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var id int64
			var label, plate, cat, fn, ln, status, period string
			var rate float64
			var start time.Time
			var end *time.Time
			var archived bool
			if err := rr.Scan(&id, &label, &plate, &cat, &fn, &ln, &status, &period, &rate, &start, &end, &archived); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			rows = append(rows, []string{
				strconv.FormatInt(id, 10), label, plate, cat, strings.TrimSpace(fn + " " + ln),
				status, period, csvMoney(rate), csvDate(start), csvDateP(end), boolJaNein(archived),
			})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	case "occupancy":
		name = "belegung"
		header = []string{"garage", "halle", "stellplaetze", "belegt", "frei", "auslastung_prozent"}
		rr, err := h.Pool.Query(r.Context(),
			`SELECT g.name, h.name,
			        count(DISTINCT s.id) AS spots,
			        count(v.id) FILTER (WHERE v.archived = false) AS placed
			   FROM halls h
			   JOIN garages g ON g.id = h.garage_id
			   LEFT JOIN spots s ON s.hall_id = h.id
			   LEFT JOIN vehicles v ON v.spot_id = s.id
			  GROUP BY g.name, h.name
			  ORDER BY g.name, h.name`)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var garage, halle string
			var spots, placed int64
			if err := rr.Scan(&garage, &halle, &spots, &placed); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			free := spots - placed
			if free < 0 {
				free = 0
			}
			pct := 0.0
			if spots > 0 {
				pct = float64(placed) / float64(spots) * 100
			}
			rows = append(rows, []string{
				garage, halle,
				strconv.FormatInt(spots, 10), strconv.FormatInt(placed, 10), strconv.FormatInt(free, 10),
				strconv.FormatFloat(pct, 'f', 0, 64),
			})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	// Rechnungen und Zusatzkosten fehlten als einzige Geldarten im Export: die
	// Buchhaltung bekam Zahlungen und offene Posten, aber nicht die Belege, aus denen
	// sie entstehen (Hundert 19).
	case "invoices":
		name = "rechnungen"
		header = []string{"nummer", "datum", "faellig", "person", "netto_eur", "ust_prozent",
			"ust_eur", "brutto_eur", "bezahlt_eur", "storniert", "storno_zu_nummer", "notiz"}
		rr, err := h.Pool.Query(r.Context(),
			// LEFT JOIN auf die stornierte Rechnung: eine Gutschrift ohne auflösbaren
			// Bezug soll in der Zeile stehen bleiben, nicht aus dem Export fallen.
			`SELECT i.number, i.issued_on, i.due_on, per.first_name, per.last_name,
			        i.subtotal, i.ust_rate, i.tax_amount, i.total, i.paid_amount,
			        i.canceled, COALESCE(c.number, ''), i.note
			   FROM invoices i
			   JOIN persons per ON per.id = i.person_id
			   LEFT JOIN invoices c ON c.id = i.cancels_id
			  ORDER BY i.issued_on DESC, i.id DESC`)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var number, fn, ln, cancelsNumber, note string
			var issuedOn time.Time
			var dueOn *time.Time
			var subtotal, ustRate, tax, total, paid float64
			var canceled bool
			if err := rr.Scan(&number, &issuedOn, &dueOn, &fn, &ln,
				&subtotal, &ustRate, &tax, &total, &paid, &canceled, &cancelsNumber, &note); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			rows = append(rows, []string{
				number, csvDate(issuedOn), csvDateP(dueOn), strings.TrimSpace(fn + " " + ln),
				// USt-Satz wie die Geldspalten mit Komma — deutsches Excel liest '20.00' als Text.
				csvMoney(subtotal), csvMoney(ustRate), csvMoney(tax),
				csvMoney(total), csvMoney(paid), boolJaNein(canceled), cancelsNumber, note,
			})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	case "charges":
		name = "zusatzkosten"
		header = []string{"datum", "person", "gefaehrt_id", "beschreibung", "menge",
			"einzelbetrag_eur", "gesamt_eur", "bezahlt"}
		rr, err := h.Pool.Query(r.Context(),
			`SELECT c.charged_on, per.first_name, per.last_name, c.vehicle_id,
			        c.description, c.quantity, c.amount, c.paid
			   FROM charges c
			   JOIN persons per ON per.id = c.person_id
			  ORDER BY c.charged_on DESC, c.id DESC`)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}
		defer rr.Close()
		for rr.Next() {
			var chargedOn time.Time
			var fn, ln, description string
			var vid *int64
			var quantity, amount float64
			var paid bool
			if err := rr.Scan(&chargedOn, &fn, &ln, &vid, &description, &quantity, &amount, &paid); err != nil {
				writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
				return
			}
			veh := ""
			if vid != nil {
				veh = strconv.FormatInt(*vid, 10)
			}
			// Die Gesamtsumme wird MITGELIEFERT statt der Tabellenkalkulation überlassen:
			// amount ist der Einzelbetrag, und wer das übersieht, addiert die falsche
			// Spalte — bei einer Menge von 3 um den Faktor 3 daneben.
			rows = append(rows, []string{
				csvDate(chargedOn), strings.TrimSpace(fn + " " + ln), veh, description,
				csvMoney(quantity), csvMoney(amount),
				csvMoney(amount * quantity), boolJaNein(paid),
			})
		}
		if rr.Err() != nil {
			writeError(w, http.StatusInternalServerError, "Export fehlgeschlagen")
			return
		}

	default:
		writeError(w, http.StatusNotFound, "unbekannter Export")
		return
	}

	if !writeCSVDownload(w, r, name, header, rows, h.now()) {
		return
	}
	// Bulk exports of personal and payment data belong in the trail (who took
	// which list when), like the Art. 15 export and backup creation.
	h.auditExport(r, "csv", "CSV-Export "+name+" ("+strconv.Itoa(len(rows))+" Zeilen)")
}

// auditExport records that data left the server. The client may already have
// disconnected (the data is out anyway), so the entry does not inherit the
// request's cancellation; it gets its own short deadline instead.
func (h *Handler) auditExport(r *http.Request, entity, summary string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
	defer cancel()
	h.audit(r.WithContext(ctx), "export", entity, 0, summary)
}

// writeCSVDownload sends header and rows as a ;-separated, BOM-prefixed CSV
// attachment named parkrr-<name>-<date>.csv. Every data cell is guarded against
// formula injection; the file is built in memory so a writer error becomes a
// clean 500 instead of a truncated 200 (finding OPS-05). Reports whether the file was sent.
func writeCSVDownload(w http.ResponseWriter, r *http.Request, name string, header []string, rows [][]string, now time.Time) bool {
	for i := range rows {
		for j := range rows[i] {
			rows[i][j] = csvSafe(rows[i][j])
		}
	}
	var buf bytes.Buffer
	buf.Write([]byte{0xEF, 0xBB, 0xBF}) // UTF-8 BOM for Excel
	cw := csv.NewWriter(&buf)
	cw.Comma = ';'
	if err := cw.Write(header); err != nil {
		serverError(w, r, "Export fehlgeschlagen", err)
		return false
	}
	if err := cw.WriteAll(rows); err != nil {
		serverError(w, r, "Export fehlgeschlagen", err)
		return false
	}
	cw.Flush()
	if err := cw.Error(); err != nil {
		serverError(w, r, "Export fehlgeschlagen", err)
		return false
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Disposition",
		`attachment; filename="parkrr-`+name+`-`+now.Format("2006-01-02")+`.csv"`)
	_, _ = w.Write(buf.Bytes())
	return true
}

func boolJaNein(b bool) string {
	if b {
		return "ja"
	}
	return ""
}

// personNames returns id -> "Vorname Nachname" for every person.
func (h *Handler) personNames(r *http.Request) (map[int64]string, error) {
	names := map[int64]string{}
	rows, err := h.Pool.Query(r.Context(), `SELECT id, first_name, last_name FROM persons`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var fn, ln string
		if err := rows.Scan(&id, &fn, &ln); err != nil {
			return nil, err
		}
		names[id] = strings.TrimSpace(fn + " " + ln)
	}
	return names, rows.Err()
}
