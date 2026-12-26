package handlers

import (
	"net/http"
	"time"
)

// timelineEvent ist ein Eintrag im Verlauf einer Person (Hundert 56).
type timelineEvent struct {
	At    time.Time `json:"at"`
	Kind  string    `json:"kind"` // payment | invoice | charge | status | handover | agreement
	Text  string    `json:"text"`
	RefID int64     `json:"ref_id,omitempty"`
}

// PersonTimeline liefert die Geschichte einer Person in EINEM Strom: Zahlungen,
// Rechnungen, Zusatzkosten, Statuswechsel der Gefährte, Übergaben, Pauschalen
// (Hundert 56). Bisher steckten diese Ereignisse in fünf Reitern — "was ist bei
// Familie X zuletzt passiert?" hieß fünfmal blättern.
//
// Aus den DOMÄNENTABELLEN, nicht aus dem Audit-Log: das Audit ist rollenbeschränkt
// (admin), unterliegt Aufbewahrungsfenstern und spricht Technik ("update person");
// die Domänentabellen sind die Wahrheit, die auch Bearbeiter sehen dürfen.
func (h *Handler) PersonTimeline(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	limit, offset := pageParams(r, 100, 500)

	// Ein UNION über die Quellen, einheitlich (at, kind, text, ref): sortiert und
	// begrenzt IN der Datenbank, damit eine lange Kundengeschichte nicht komplett
	// in den Speicher wandert.
	//
	// DATE-Spalten werden ueber `::timestamp AT TIME ZONE 'UTC'` zur UTC-Mitternacht
	// gehoben, NICHT ueber `::timestamptz`. Letzteres legt die Zeitzone der Sitzung
	// zugrunde — und die ist seit der Geschaeftszeitzone (PARKRR_TIMEZONE) an den
	// Betrieb gebunden. Dieselbe Zahlung kaeme dann hier auf 09.09. 22:00 UTC und
	// ueber /payments (pgx dekodiert DATE als UTC-Mitternacht) auf 10.09. 00:00 UTC;
	// im Browser waere sie je nach dessen Zeitzone zwei verschiedene Kalendertage.
	// Unten geht `at` deshalb auch in UTC hinaus: Nur als „…T00:00:00Z“ erkennt die App den
	// Kalendertag (fmtDate). pgx liefert TIMESTAMPTZ sonst in der Geschaeftszeitzone.
	rows, err := h.Pool.Query(r.Context(), `
		SELECT at, kind, text, ref FROM (
			SELECT p.paid_on::timestamp AT TIME ZONE 'UTC' AS at, 'payment' AS kind,
			       CASE WHEN p.reversed THEN 'Zahlung storniert: ' ELSE 'Zahlung erhalten: ' END
			         || to_char(p.amount, 'FM999G999G990D00') || ' € (' || p.method || ')' AS text,
			       p.id AS ref
			  FROM payments p WHERE p.person_id = $1
			UNION ALL
			SELECT i.issued_on::timestamp AT TIME ZONE 'UTC', 'invoice',
			       CASE WHEN i.cancels_id IS NOT NULL THEN 'Storno-Rechnung ' ELSE 'Rechnung ' END
			         || i.number || ' über ' || to_char(i.total, 'FM999G999G990D00') || ' €',
			       i.id
			  FROM invoices i WHERE i.person_id = $1
			UNION ALL
			SELECT c.charged_on::timestamp AT TIME ZONE 'UTC', 'charge',
			       'Zusatzkosten: ' || c.description || ' (' || to_char(c.amount * c.quantity, 'FM999G999G990D00') || ' €)',
			       c.id
			  FROM charges c WHERE c.person_id = $1
			UNION ALL
			SELECT vsh.created_at, 'status',
			       COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), 'Gefährt')
			         || ': ' || vsh.old_status || ' → ' || vsh.new_status
			         || CASE WHEN vsh.note <> '' THEN ' — ' || vsh.note ELSE '' END,
			       vsh.vehicle_id
			  FROM vehicle_status_history vsh LEFT JOIN vehicles v ON v.id = vsh.vehicle_id AND v.person_id = vsh.owner_person_id
			 WHERE vsh.owner_person_id = $1
			UNION ALL
			SELECT ho.created_at, 'handover',
			       CASE WHEN ho.direction = 'einlagerung' THEN 'Einlagerung: ' ELSE 'Auslagerung: ' END
			         || COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), 'Gefährt')
			         || CASE WHEN ho.signer_name <> '' THEN ' (unterschrieben: ' || ho.signer_name || ')' ELSE '' END,
			       ho.id
			  FROM `+recordedHandovers+` ho LEFT JOIN vehicles v ON v.id = ho.vehicle_id AND v.person_id = ho.person_id
			 WHERE ho.person_id = $1
			UNION ALL
			SELECT fp.start_date::timestamp AT TIME ZONE 'UTC', 'agreement',
			       'Pauschale vereinbart: ' || to_char(fp.amount, 'FM999G999G990D00') || ' € / '
			         || CASE WHEN fp.period = 'monthly' THEN 'Monat' ELSE 'Jahr' END,
			       fp.id
			  FROM flat_rate_periods fp WHERE fp.person_id = $1
			UNION ALL
			-- Ruhezeit („Kurz weg“): Beginn und, sobald zurück, das Ende.
			SELECT vp.start_date::timestamp AT TIME ZONE 'UTC', 'pause',
			       'Kurz weg: ' || COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), 'Gefährt')
			         || CASE WHEN vp.ended THEN ' bis ' || to_char(vp.until, 'DD.MM.YYYY') || ', zurück'
			                 WHEN vp.until IS NOT NULL THEN ', Rückkehr geplant ' || to_char(vp.until + 1, 'DD.MM.YYYY')
			                 ELSE ', Rückkehr offen' END,
			       vp.vehicle_id
			  FROM vehicle_pauses vp LEFT JOIN vehicles v ON v.id = vp.vehicle_id AND v.person_id = vp.owner_person_id
			 WHERE vp.owner_person_id = $1
		) ev
		ORDER BY at DESC, kind, ref DESC
		LIMIT $2 OFFSET $3`, id, limit, offset)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	defer rows.Close()
	out := []timelineEvent{}
	for rows.Next() {
		var e timelineEvent
		if err := rows.Scan(&e.At, &e.Kind, &e.Text, &e.RefID); err != nil {
			serverError(w, r, "scan failed", err)
			return
		}
		e.At = e.At.UTC()
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}
