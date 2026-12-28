package handlers

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// Ruhezeit („Kurz weg“): ein eingelagertes Gefährt ist ein paar Wochen unterwegs und
// kommt zurück. Entscheidungen vom 16.10.2026: Platz halten (Standard) oder freigeben,
// keine Haltegebühr, gekürzt ab dem ersten Tag, unter einer Pauschale nur vermerkt,
// vorab bezahlt verschiebt „bezahlt bis“, gebundene Nebenkosten ruhen mit, Kunden
// fragen im Portal an. Die Abrechnung rechnet die Lücke über models.Pause (sliceCents);
// hier stehen die Regeln drumherum. Der Status bleibt „eingelagert“ — „unterwegs“ ist
// ein Zustand davon, keine vierte Stellung.

var openUntil = time.Date(9999, 12, 31, 0, 0, 0, 0, time.UTC)

type vehiclePause struct {
	ID         int64      `json:"id"`
	VehicleID  int64      `json:"vehicle_id"`
	From       time.Time  `json:"from"`
	Until      *time.Time `json:"until"`
	Ended      bool       `json:"ended"`
	HoldSpot   bool       `json:"hold_spot"`
	PrevSpotID *int64     `json:"prev_spot_id"`
	Note       string     `json:"note"`
	Source     string     `json:"source"`
	CreatedAt  time.Time  `json:"created_at"`
	paidBefore *time.Time
	// How large the plan drew the vehicle when it gave up its spot (vehicleSizeOnPlan). nil: not
	// known, the pause began before that was noted (migration 110).
	prevLength, prevWidth *float64
}

const pauseCols = `id, vehicle_id, start_date, until, ended, hold_spot, prev_spot_id, note, source, created_at, paid_through_before, prev_length_m, prev_width_m`

func scanPause(row rowScanner) (vehiclePause, error) {
	var p vehiclePause
	err := row.Scan(&p.ID, &p.VehicleID, &p.From, &p.Until, &p.Ended, &p.HoldSpot, &p.PrevSpotID, &p.Note, &p.Source, &p.CreatedAt, &p.paidBefore, &p.prevLength, &p.prevWidth)
	return p, err
}

// billingEnd: bis wann die Ruhezeit die Abrechnung aussetzt (offen, bis „Ist zurück“).
func (p vehiclePause) billingEnd() time.Time {
	if p.Ended && p.Until != nil {
		return *p.Until
	}
	return openUntil
}

// pauseLockedThrough: letzter Tag, den eine nicht stornierte Rechnung für die Miete
// des Gefährts oder seine gebundenen Nebenkosten schon abgerechnet hat. Eine Ruhezeit
// darf davor nichts ändern — eine gestellte Rechnung bleibt, wie sie ist. Alte
// Positionen ohne Periode haben bis zum Rechnungstag abgerechnet (invoicedDays).
func (h *Handler) pauseLockedThrough(ctx context.Context, q dbQuerier, vehicleID int64) (time.Time, error) {
	rows, err := q.Query(ctx,
		`SELECT s.period_key, i.issued_on, COALESCE(rc.start_date, v.start_date),
		        CASE WHEN rc.id IS NULL THEN `+billedEndSQL+` ELSE rc.end_date END
		   FROM invoice_source s
		   JOIN invoices i ON i.id = s.invoice_id
		   JOIN vehicles v ON v.id = $1
		   LEFT JOIN recurring_charges rc ON s.kind = 'recurring' AND rc.id = s.ref_id
		  WHERE NOT i.canceled AND ((s.kind = 'vehicle' AND s.ref_id = v.id) OR rc.vehicle_id = v.id)`, vehicleID)
	if err != nil {
		return time.Time{}, err
	}
	defer rows.Close()
	var last time.Time
	for rows.Next() {
		var key string
		var issued, start time.Time
		var stayEnd *time.Time
		if err := rows.Scan(&key, &issued, &start, &stayEnd); err != nil {
			return time.Time{}, err
		}
		end := periodKeyEnd(key)
		if key == "" {
			if from, until := invoicedDays(start, stayEnd, key, issued); from.Before(until) {
				end = until
			}
		}
		if !end.IsZero() {
			if d := end.AddDate(0, 0, -1); d.After(last) {
				last = d
			}
		}
	}
	return last, rows.Err()
}

func lockedMsg(locked time.Time) string {
	return "Bis " + locked.Format("02.01.2006") + " ist schon abgerechnet. Frühester möglicher Tag: " + locked.AddDate(0, 0, 1).Format("02.01.2006") + "."
}

// shiftPaidThrough: vorab bezahlte Ruhetage verschieben „bezahlt bis“ um ebenso viele
// Miettage nach hinten (Ruhetage zählen dabei nicht). Kein Geld fließt.
func shiftPaidThrough(paidThrough, from, until time.Time, end *time.Time, paused func(time.Time) bool) time.Time {
	overlapEnd := paidThrough
	if until.Before(overlapEnd) {
		overlapEnd = until
	}
	if overlapEnd.Before(from) {
		return paidThrough
	}
	days := int(overlapEnd.Sub(from).Hours()/24) + 1
	d := paidThrough
	for days > 0 {
		d = d.AddDate(0, 0, 1)
		if end != nil && d.After(*end) {
			return *end
		}
		if paused(d) {
			continue
		}
		days--
	}
	return d
}

// Share invoice/payment locks and take the vehicle row before its pause row,
// including collection's status change, to keep the lock order stable.
func (h *Handler) loadPause(ctx context.Context, tx pgx.Tx, id int64) (vehiclePause, error) {
	var vehicleID int64
	if err := tx.QueryRow(ctx, `SELECT vehicle_id FROM vehicle_pauses WHERE id = $1`, id).Scan(&vehicleID); err != nil {
		return vehiclePause{}, err
	}
	if err := lockFinancialSourceTx(ctx, tx, "vehicle", vehicleID, 0); err != nil {
		return vehiclePause{}, err
	}
	return scanPause(tx.QueryRow(ctx, `SELECT `+pauseCols+` FROM vehicle_pauses WHERE id = $1 FOR UPDATE`, id))
}

func (h *Handler) listPauses(ctx context.Context, q dbQuerier, vehicleID int64) ([]vehiclePause, error) {
	rows, err := q.Query(ctx, `SELECT `+pauseCols+` FROM vehicle_pauses WHERE vehicle_id = $1 ORDER BY start_date`, vehicleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []vehiclePause{}
	for rows.Next() {
		p, err := scanPause(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// VehiclePauses: GET /api/vehicles/{id}/pauses.
func (h *Handler) VehiclePauses(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	out, err := h.listPauses(r.Context(), h.Pool, id)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

type pauseIn struct {
	From     *string `json:"from"`
	Until    *string `json:"until"`
	HoldSpot *bool   `json:"hold_spot"`
	Note     string  `json:"note"`
}

// errPauseRule trägt eine Regelverletzung mit Status und deutscher Meldung.
type errPauseRule struct {
	status int
	msg    string
}

func (e errPauseRule) Error() string { return e.msg }

// createPauseTx legt eine Ruhezeit an (gemeinsamer Weg für Betreiber und Portal-Übernahme).
func (h *Handler) createPauseTx(ctx context.Context, tx pgx.Tx, vehicleID int64, in pauseIn, source string, by *int64) (vehiclePause, error) {
	today := startOfDayUTC(h.now())
	from := today
	if in.From != nil && trim(*in.From) != "" {
		d, err := parseOptDate(in.From)
		if err != nil || d == nil {
			return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Beginn als JJJJ-MM-TT"}
		}
		from = *d
	}
	var until *time.Time
	if in.Until != nil && trim(*in.Until) != "" {
		d, err := parseOptDate(in.Until)
		if err != nil || d == nil {
			return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Rückkehr als JJJJ-MM-TT"}
		}
		if d.Before(from) {
			return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Die Rückkehr liegt vor dem Beginn"}
		}
		until = d
	}
	hold := in.HoldSpot == nil || *in.HoldSpot
	note := trim(in.Note)
	if !validNoteLength(note) {
		return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Notiz zu lang"}
	}
	var (
		status   string
		archived bool
		start    time.Time
		end      *time.Time
		spotID   *int64
		heldSpot *int64
	)
	if !hold {
		// Giving the spot up names it in the pause (a foreign key on the spot): lock
		// it before the vehicle. Which spot that is, is read without a lock and
		// checked again once the vehicle is locked.
		if err := tx.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id = $1`, vehicleID).Scan(&spotID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return vehiclePause{}, errPauseRule{http.StatusNotFound, "Gefährt nicht gefunden"}
			}
			return vehiclePause{}, err
		}
		var err error
		if heldSpot, err = lockPauseSpot(ctx, tx, spotID); err != nil {
			return vehiclePause{}, err
		}
	}
	if err := lockFinancialSourceTx(ctx, tx, "vehicle", vehicleID, 0); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return vehiclePause{}, errPauseRule{http.StatusNotFound, "Gefährt nicht gefunden"}
		}
		return vehiclePause{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT status, archived, start_date, end_date, spot_id FROM vehicles WHERE id = $1 FOR UPDATE`, vehicleID).
		Scan(&status, &archived, &start, &end, &spotID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return vehiclePause{}, errPauseRule{http.StatusNotFound, "Gefährt nicht gefunden"}
		}
		return vehiclePause{}, err
	}
	if !hold && !sameSpotID(spotID, heldSpot) {
		return vehiclePause{}, errPauseSpotMoved
	}
	if archived || status != models.StatusStored {
		return vehiclePause{}, errPauseRule{http.StatusConflict, "Nur ein eingelagertes Gefährt kann kurz weg sein"}
	}
	if from.Before(start) || (end != nil && from.After(*end)) {
		return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Die Ruhezeit muss in der Einlagerung liegen"}
	}
	if !hold && from.After(today) {
		return vehiclePause{}, errPauseRule{http.StatusBadRequest, "Den Platz freigeben geht erst am Abfahrtstag"}
	}
	locked, err := h.pauseLockedThrough(ctx, tx, vehicleID)
	if err != nil {
		return vehiclePause{}, err
	}
	if !from.After(locked) && !locked.IsZero() {
		return vehiclePause{}, errPauseRule{http.StatusConflict, lockedMsg(locked)}
	}
	var overlap bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM vehicle_pauses WHERE vehicle_id = $1
		    AND start_date <= COALESCE($3::date, 'infinity'::date)
		    AND (CASE WHEN ended THEN until ELSE 'infinity'::date END) >= $2)`, vehicleID, from, until).Scan(&overlap); err != nil {
		return vehiclePause{}, err
	}
	if overlap {
		return vehiclePause{}, errPauseRule{http.StatusConflict, "Überschneidet sich mit einer anderen Ruhezeit"}
	}
	var prev *int64
	var prevLength, prevWidth *float64
	if !hold && spotID != nil {
		prev = spotID
		length, width, err := vehicleSizeOnPlan(ctx, tx, vehicleID)
		if err != nil {
			return vehiclePause{}, err
		}
		prevLength, prevWidth = &length, &width
		if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id = NULL, updated_at = now() WHERE id = $1`, vehicleID); err != nil {
			return vehiclePause{}, err
		}
		// The spot loses its occupant, and with it the size it may have taken from
		// the vehicle: a new version, as when the vehicle comes back.
		if err := touchPauseSpot(ctx, tx, *spotID); err != nil {
			return vehiclePause{}, err
		}
	}
	return scanPause(tx.QueryRow(ctx,
		`INSERT INTO vehicle_pauses (vehicle_id, start_date, until, hold_spot, prev_spot_id, prev_length_m, prev_width_m, note, source, created_by)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING `+pauseCols,
		vehicleID, from, until, hold, prev, prevLength, prevWidth, note, source, by))
}

func writePauseErr(w http.ResponseWriter, r *http.Request, err error) {
	if writeSettlementConflict(w, err) {
		return
	}
	var rule errPauseRule
	if errors.As(err, &rule) {
		writeError(w, rule.status, rule.msg)
		return
	}
	serverError(w, r, "could not save pause", err)
}

func actor(r *http.Request) *int64 {
	if u, ok := auth.UserFrom(r.Context()); ok && u != nil {
		return &u.ID
	}
	return nil
}

// StartPause: POST /api/vehicles/{id}/pause {from?, until?, hold_spot?, note?}.
func (h *Handler) StartPause(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var in pauseIn
	if err := decodeJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var p vehiclePause
	err := h.pauseTx(r.Context(), func(tx pgx.Tx) error {
		var err error
		p, err = h.createPauseTx(r.Context(), tx, id, in, "betreiber", actor(r))
		return err
	})
	if err != nil {
		writePauseErr(w, r, err)
		return
	}
	h.auditCreated(r, "vehicle_pause", p.ID, "Ruhezeit ab "+p.From.Format("02.01.2006")+" eingetragen", map[string]any{
		"vehicle_id": id, "from": p.From.Format(dateLayout), "until": dateOrNil(p.Until), "hold_spot": p.HoldSpot,
	})
	writeJSON(w, http.StatusCreated, p)
}

// ExtendPause: PUT /api/vehicle-pauses/{id} {until} — geplante Rückkehr ändern (+1 Woche).
// Solange die Ruhezeit läuft, ändert das an der Abrechnung nichts.
func (h *Handler) ExtendPause(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var in struct {
		Until *string `json:"until"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var until *time.Time
	if in.Until != nil && trim(*in.Until) != "" {
		d, err := parseOptDate(in.Until)
		if err != nil || d == nil {
			writeError(w, http.StatusBadRequest, "Rückkehr als JJJJ-MM-TT")
			return
		}
		until = d
	}
	var p vehiclePause
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		var err error
		p, err = h.loadPause(r.Context(), tx, id)
		if err != nil {
			return err
		}
		if p.Ended {
			return errPauseRule{http.StatusConflict, "Die Ruhezeit ist schon beendet"}
		}
		if until != nil && until.Before(p.From) {
			return errPauseRule{http.StatusBadRequest, "Die Rückkehr liegt vor dem Beginn"}
		}
		ct, err := tx.Exec(r.Context(), `UPDATE vehicle_pauses SET until = $2, updated_at = now() WHERE id = $1 AND NOT ended`, id, until)
		if err != nil {
			return err
		}
		if ct.RowsAffected() != 1 {
			return errPauseRule{http.StatusConflict, "Die Ruhezeit ist schon beendet"}
		}
		return nil
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		writePauseErr(w, r, err)
		return
	}
	h.auditChange(r, "update", "vehicle_pause", id, "Geplante Rückkehr geändert",
		diffFields(map[string]any{"until": dateOrNil(p.Until)}, map[string]any{"until": dateOrNil(until)}))
	p.Until = until
	writeJSON(w, http.StatusOK, p)
}

// ReturnFromPause: POST /api/vehicle-pauses/{id}/return {on?} — „Ist zurück“. Der
// Rückkehrtag zählt wieder als Miettag; die Ruhezeit endet am Tag davor. War die Miete
// vorab bezahlt, verschiebt sich „bezahlt bis“ um die Ruhetage. Ein freigegebener Platz
// wird wieder belegt, wenn er noch frei und das Gefährt noch so groß ist wie bei der
// Abfahrt. Sonst nennt die Antwort den Grund (relink_refused) und die Halle des Platzes.
func (h *Handler) ReturnFromPause(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var in struct {
		On *string `json:"on"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	on := startOfDayUTC(h.now())
	if in.On != nil && trim(*in.On) != "" {
		d, err := parseOptDate(in.On)
		if err != nil || d == nil {
			writeError(w, http.StatusBadRequest, "Rückkehrtag als JJJJ-MM-TT")
			return
		}
		on = *d
	}
	// Ausbauplan O6: der Hallendienst trägt die Rückkehr ein, die er in der Halle sieht.
	// Er startet damit nur die Miete wieder; ein Tag in der Zukunft hielte sie an.
	if hallStaff(r) && on.After(startOfDayUTC(h.now())) {
		writeError(w, http.StatusForbidden, "Der Hallendienst trägt eine Rückkehr bis heute ein")
		return
	}
	var p vehiclePause
	var removed bool
	var spot relink
	var newPaid *time.Time
	err := h.pauseTx(r.Context(), func(tx pgx.Tx) error {
		p, removed, spot, newPaid = vehiclePause{}, false, relink{}, nil
		returnSpot, err := h.lockPauseReturnSpot(r.Context(), tx, id)
		if err != nil {
			return err
		}
		if p, err = h.loadPause(r.Context(), tx, id); err != nil {
			return err
		}
		if !sameSpotID(p.PrevSpotID, returnSpot) {
			return errPauseSpotMoved
		}
		if p.Ended {
			return errPauseRule{http.StatusConflict, "Die Ruhezeit ist schon beendet"}
		}
		if on.Before(p.From) {
			return errPauseRule{http.StatusBadRequest, "Der Rückkehrtag liegt vor dem Beginn"}
		}
		var paidThrough, end *time.Time
		if err := tx.QueryRow(r.Context(), `SELECT paid_through, end_date FROM vehicles WHERE id = $1 FOR UPDATE`, p.VehicleID).Scan(&paidThrough, &end); err != nil {
			return err
		}
		locked, err := h.pauseLockedThrough(r.Context(), tx, p.VehicleID)
		if err != nil {
			return err
		}
		last := on.AddDate(0, 0, -1)
		if !locked.IsZero() && last.Before(locked) {
			return errPauseRule{http.StatusConflict, lockedMsg(locked)}
		}
		if on.Equal(p.From) {
			// Am selben Tag zurück: es gab keinen Ruhetag, die Ruhezeit entfällt.
			// Das LÖSCHT die Ruhezeit und ändert damit rückwirkend die Abrechnung. Der
			// Hallendienst darf das nur für eine Ruhezeit, die heute begonnen hat
			// (gerade angelegt, gleich wieder da); eine ältere entfernt ein Bearbeiter.
			if hallStaff(r) && p.From.Before(startOfDayUTC(h.now())) {
				return errPauseRule{http.StatusForbidden, "Eine ältere Ruhezeit ganz zu entfernen ist Sache eines Bearbeiters – bitte einen Rückkehrtag nach dem Beginn wählen oder das Büro fragen"}
			}
			removed = true
			if _, err := tx.Exec(r.Context(), `DELETE FROM vehicle_pauses WHERE id = $1`, id); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(r.Context(), `UPDATE vehicle_pauses SET until = $2, ended = true, paid_through_before = $3, updated_at = now() WHERE id = $1`,
				id, last, paidThrough); err != nil {
				return err
			}
			if paidThrough != nil {
				others, err := h.listPauses(r.Context(), tx, p.VehicleID)
				if err != nil {
					return err
				}
				paused := func(d time.Time) bool {
					for _, o := range others {
						oe := o.billingEnd()
						if o.ID == id {
							oe = last
						}
						if !d.Before(o.From) && !d.After(oe) {
							return true
						}
					}
					return false
				}
				np := shiftPaidThrough(*paidThrough, p.From, last, end, paused)
				if !np.Equal(*paidThrough) {
					newPaid = &np
					if _, err := tx.Exec(r.Context(), `UPDATE vehicles SET paid_through = $2, updated_at = now() WHERE id = $1`, p.VehicleID, np); err != nil {
						return err
					}
				}
			}
		}
		spot, err = relinkPausedVehicle(r.Context(), tx, p)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		writePauseErr(w, r, err)
		return
	}
	if removed {
		h.auditDeleted(r, "vehicle_pause", id, "Ruhezeit entfällt (am selben Tag zurück)", map[string]any{
			"vehicle_id": p.VehicleID, "from": p.From.Format(dateLayout)})
	} else {
		spotAfter := any(nil)
		if spot.Relinked {
			spotAfter = *p.PrevSpotID
		}
		h.auditChange(r, "update", "vehicle_pause", id, "Ist zurück: Ruhezeit bis "+on.AddDate(0, 0, -1).Format("02.01.2006"),
			diffFields(map[string]any{"until": dateOrNil(p.Until), "ended": false, "paid_through_before": nil, "paid_through": nil, "spot_id": nil},
				map[string]any{"until": on.AddDate(0, 0, -1).Format(dateLayout), "ended": true, "paid_through_before": "gemerkt",
					"paid_through": dateOrNil(newPaid), "spot_id": spotAfter}))
	}
	if hallStaff(r) {
		newPaid = nil // „bezahlt bis“ gehört zum Geld (Ausbau 35)
	}
	writeJSON(w, http.StatusOK, struct {
		Removed     bool       `json:"removed"`
		PaidThrough *time.Time `json:"paid_through"`
		relink
	}{removed, newPaid, spot})
}

// CollectFromPause: POST /api/vehicle-pauses/{id}/collect — „Doch abgeholt“. Daraus
// wird ein normales Abholen am ersten Ruhetag (über den Statuswechsel), die Ruhezeit
// entfällt.
func (h *Handler) CollectFromPause(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var p vehiclePause
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		var err error
		p, err = h.loadPause(r.Context(), tx, id)
		if err != nil {
			return err
		}
		if p.Ended {
			return errPauseRule{http.StatusConflict, "Die Ruhezeit ist schon beendet"}
		}
		locked, err := h.pauseLockedThrough(r.Context(), tx, p.VehicleID)
		if err != nil {
			return err
		}
		if !locked.IsZero() && !p.From.After(locked) {
			return errPauseRule{http.StatusConflict, lockedMsg(locked) + " Bitte über Storno und Gutschrift korrigieren."}
		}
		ct, err := tx.Exec(r.Context(), `DELETE FROM vehicle_pauses WHERE id = $1`, id)
		if err != nil {
			return err
		}
		if ct.RowsAffected() != 1 {
			return errPauseRule{http.StatusConflict, "Die Ruhezeit wurde zwischenzeitlich geändert – bitte neu laden"}
		}
		if err := h.changeVehicleStatusTx(r, tx, p.VehicleID, statusRequest{
			Status: models.StatusCollected, Date: p.From.Format(dateLayout), Note: "Doch abgeholt (Ruhezeit entfällt)",
		}); err != nil {
			return err
		}
		return h.auditDeletedTx(r.Context(), tx, r, "vehicle_pause", id,
			"Doch abgeholt: Ruhezeit entfällt, Abholung am "+p.From.Format("02.01.2006"),
			map[string]any{"vehicle_id": p.VehicleID, "from": p.From.Format(dateLayout), "until": dateOrNil(p.Until)})
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		var statusErr *vehicleStatusError
		if errors.As(err, &statusErr) || writeSettlementConflict(w, err) {
			if statusErr != nil {
				writeVehicleStatusError(w, r, err)
			}
			return
		}
		writePauseErr(w, r, err)
		return
	}
	h.autoArchiveIfClosed(r, p.VehicleID)
	writeJSON(w, http.StatusOK, map[string]any{"collected": true, "end_date": p.From.Format(dateLayout)})
}

// DeletePause: DELETE /api/vehicle-pauses/{id} — Fehleintrag zurücknehmen. Nur ohne
// abgerechnete Tage; „bezahlt bis“ und ein freigegebener Platz kehren zurück (der Platz
// unter denselben Bedingungen und mit denselben Angaben in der Antwort wie bei „Ist zurück“).
func (h *Handler) DeletePause(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var p vehiclePause
	var spot relink
	err := h.pauseTx(r.Context(), func(tx pgx.Tx) error {
		returnSpot, err := h.lockPauseReturnSpot(r.Context(), tx, id)
		if err != nil {
			return err
		}
		if p, err = h.loadPause(r.Context(), tx, id); err != nil {
			return err
		}
		if !sameSpotID(p.PrevSpotID, returnSpot) {
			return errPauseSpotMoved
		}
		locked, err := h.pauseLockedThrough(r.Context(), tx, p.VehicleID)
		if err != nil {
			return err
		}
		if !locked.IsZero() && !p.From.After(locked) {
			return errPauseRule{http.StatusConflict, lockedMsg(locked) + " Die Ruhezeit lässt sich nicht mehr entfernen."}
		}
		if p.Ended && p.paidBefore != nil {
			var paidThrough, end *time.Time
			if err := tx.QueryRow(r.Context(), `SELECT paid_through, end_date FROM vehicles WHERE id = $1`, p.VehicleID).Scan(&paidThrough, &end); err != nil {
				return err
			}
			pauses, err := h.listPauses(r.Context(), tx, p.VehicleID)
			if err != nil {
				return err
			}
			shifted := shiftPaidThrough(*p.paidBefore, p.From, *p.Until, end, func(d time.Time) bool {
				for _, other := range pauses {
					if !d.Before(other.From) && !d.After(other.billingEnd()) {
						return true
					}
				}
				return false
			})
			if !shifted.Equal(*p.paidBefore) {
				if paidThrough == nil || !paidThrough.Equal(shifted) {
					return errPauseRule{http.StatusConflict, "Bezahlt bis wurde seit der Rückkehr geändert. Bitte die spätere Zahlung oder Änderung zuerst korrigieren."}
				}
				if _, err := tx.Exec(r.Context(), `UPDATE vehicles SET paid_through = $2, updated_at = now() WHERE id = $1`, p.VehicleID, *p.paidBefore); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(r.Context(), `DELETE FROM vehicle_pauses WHERE id = $1`, id); err != nil {
			return err
		}
		spot, err = relinkPausedVehicle(r.Context(), tx, p)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if err != nil {
		writePauseErr(w, r, err)
		return
	}
	h.auditDeleted(r, "vehicle_pause", id, "Ruhezeit gelöscht", map[string]any{
		"vehicle_id": p.VehicleID, "from": p.From.Format(dateLayout), "until": dateOrNil(p.Until), "ended": p.Ended})
	writeJSON(w, http.StatusOK, struct {
		Deleted bool `json:"deleted"`
		relink
	}{true, spot})
}

// PausePreview: GET /api/vehicles/{id}/pause-preview?from=&until= — was die Ruhezeit an
// Miete spart, aus derselben Rechnung wie die Abrechnung.
func (h *Handler) PausePreview(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	q := r.URL.Query()
	if raw := q.Get("from"); raw != "" && !validDateLength(raw) {
		writeError(w, http.StatusBadRequest, "from is too long")
		return
	}
	if raw := q.Get("until"); raw != "" && !validDateLength(raw) {
		writeError(w, http.StatusBadRequest, "until is too long")
		return
	}
	parse := func(s string) *time.Time {
		if s == "" {
			return nil
		}
		d, err := parseOptDate(&s)
		if err != nil {
			return nil
		}
		return d
	}
	from := parse(q.Get("from"))
	if from == nil {
		t := startOfDayUTC(h.now())
		from = &t
	}
	until := parse(q.Get("until"))
	vehicles, cats, err := h.loadVehiclesWithCategories(r, 0)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	var v *models.Vehicle
	for i := range vehicles {
		if vehicles[i].ID == id {
			v = &vehicles[i]
		}
	}
	if v == nil {
		writeError(w, http.StatusNotFound, "Gefährt nicht gefunden")
		return
	}
	ags, err := h.loadAllAgreements(r.Context(), v.PersonID)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	setFlatRateCoverage(vehicles, ags, h.now())
	cat := cats[v.CategoryID]
	out := map[string]any{"flat_rate": v.FlatRateCovered, "rate": v.RateAt(cat, *from), "period": v.BillingPeriod}
	if until != nil && !until.Before(*from) && !v.FlatRateCovered {
		bare := *v
		bare.Pauses = nil
		out["days"] = int(until.Sub(*from).Hours()/24) + 1
		out["saved"] = round2(bare.CostInRange(cat, *from, until.AddDate(0, 0, 1)))
	}
	writeJSON(w, http.StatusOK, out)
}

type pauseDue struct {
	PauseID    int64      `json:"pause_id"`
	VehicleID  int64      `json:"vehicle_id"`
	Label      string     `json:"label"`
	PersonName string     `json:"person_name"`
	From       time.Time  `json:"from"`
	Until      *time.Time `json:"until"`
	Reason     string     `json:"reason"` // return | open
}

// PausesDue: GET /api/pauses/due — für die Heute-Liste: Gefährte, deren geplanter
// Rückkehrtag erreicht ist, und offene Ruhezeiten, die seit 30 Tagen laufen.
func (h *Handler) PausesDue(w http.ResponseWriter, r *http.Request) {
	today := startOfDayUTC(h.now())
	rows, err := h.Pool.Query(r.Context(),
		`SELECT vp.id, v.id, COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), c.name),
		        trim(p.first_name || ' ' || p.last_name), vp.start_date, vp.until,
		        CASE WHEN vp.until IS NOT NULL THEN 'return' ELSE 'open' END
		   FROM vehicle_pauses vp
		   JOIN vehicles v ON v.id = vp.vehicle_id
		   JOIN persons p ON p.id = v.person_id
		   JOIN categories c ON c.id = v.category_id
		  WHERE NOT vp.ended AND NOT v.archived AND v.status = 'stored'
		    AND ((vp.until IS NOT NULL AND vp.until + 1 <= $1) OR (vp.until IS NULL AND vp.start_date <= $1 - 30))
		  ORDER BY COALESCE(vp.until + 1, vp.start_date), vp.id`, today)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	defer rows.Close()
	out := []pauseDue{}
	for rows.Next() {
		var d pauseDue
		if err := rows.Scan(&d.PauseID, &d.VehicleID, &d.Label, &d.PersonName, &d.From, &d.Until, &d.Reason); err != nil {
			serverError(w, r, "scan failed", err)
			return
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// touchPauseSpot advances the version of the spot a pause frees or a returning
// vehicle takes again. A spot stored without its own size takes it from the
// vehicle on it, so either change can alter what the layout editor's review
// showed; apply (spots_seen) and moves (expect_version) then notice it. The
// caller holds the spot already (lockPauseSpot).
func touchPauseSpot(ctx context.Context, tx pgx.Tx, spotID int64) error {
	_, err := tx.Exec(ctx, `UPDATE spots SET updated_at = now() WHERE id = $1`, spotID)
	return err
}

// errPauseSpotMoved: the spot a pause gives up or takes back is not the one read
// before the locks; the write starts over.
var errPauseSpotMoved = errors.New("pause spot changed while it was locked")

// lockPauseSpot takes the locks a pause needs before it locks the vehicle, in the
// order every spot writer uses: the spot's hall, then the spot (lockSpotInHalls).
// An assignment or the planner's batch holds both when it asks for the vehicle;
// a pause holding the vehicle while it waits for the spot (the foreign key of
// vehicles.spot_id or vehicle_pauses.prev_spot_id) would deadlock with it. nil:
// no spot to lock. A spot deleted in the meantime is no error: its references
// are gone with it, and the caller's re-check under the locks sees that.
func lockPauseSpot(ctx context.Context, tx pgx.Tx, spotID *int64) (*int64, error) {
	if spotID == nil {
		return nil, nil
	}
	if _, err := lockSpotInHalls(ctx, tx, *spotID, 0); err != nil {
		if errors.Is(err, errSpotGone) {
			return nil, nil
		}
		return nil, err
	}
	return spotID, nil
}

// lockPauseReturnSpot locks the spot pause id gives back ("Ist zurück", deleting
// the pause), before loadPause locks the vehicle. The caller compares the result
// with the pause's prev_spot_id once that is locked. A pause that does not exist
// is left to loadPause (404).
func (h *Handler) lockPauseReturnSpot(ctx context.Context, tx pgx.Tx, id int64) (*int64, error) {
	var prev *int64
	err := tx.QueryRow(ctx, `SELECT prev_spot_id FROM vehicle_pauses WHERE id = $1`, id).Scan(&prev)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return lockPauseSpot(ctx, tx, prev)
}

// relink is what became of the spot a vehicle gave up when its pause ends, as the answer
// says it: whether the vehicle stands there again, else why not and in which hall the spot
// is, where it can be placed.
type relink struct {
	VehicleID  int64  `json:"vehicle_id"`
	PrevSpotID *int64 `json:"prev_spot_id"` // null: it gave up none
	Relinked   bool   `json:"relinked"`
	Refused    string `json:"relink_refused,omitempty"`
	PrevHallID *int64 `json:"prev_hall_id,omitempty"` // only with a refusal
}

// Why a returning vehicle does not get back the spot it gave up.
const (
	relinkElsewhere = "elsewhere" // it has a place by now
	relinkTaken     = "taken"     // somebody else stands there
	relinkResized   = "resized"   // it is not as large any more as when it left
)

// relinkPausedVehicle puts a returning vehicle back on the spot it gave up
// (p.PrevSpotID, nil: nothing to do), or it leaves it unplaced and says why. The spot has
// the size the vehicle left with. Put back with another one, the plan would show it as
// large as before, and nobody would have checked whether it fits: walls and areas are
// known to the plan in the browser only. Whoever places it there does that.
//
// The caller holds the spot, the tariffs with it (lockPauseSpot), and the vehicle: no
// assignment and no new size can slip in between these checks and the write.
func relinkPausedVehicle(ctx context.Context, tx pgx.Tx, p vehiclePause) (relink, error) {
	res := relink{VehicleID: p.VehicleID, PrevSpotID: p.PrevSpotID}
	if p.PrevSpotID == nil {
		return res, nil
	}
	var elsewhere, taken, resized bool
	var hall *int64
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM vehicles WHERE id = $1 AND spot_id IS NOT NULL),
		        EXISTS (SELECT 1 FROM vehicles WHERE spot_id = $2),
		        (SELECT hall_id FROM spots WHERE id = $2)`, p.VehicleID, *p.PrevSpotID).Scan(&elsewhere, &taken, &hall)
	if err == nil {
		resized, err = resizedSince(ctx, tx, p)
	}
	if err != nil {
		return res, err
	}
	switch {
	case elsewhere:
		res.Refused = relinkElsewhere
	case taken:
		res.Refused = relinkTaken
	case resized:
		res.Refused = relinkResized
	}
	if res.Refused != "" {
		res.PrevHallID = hall
		return res, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id = $2, updated_at = now() WHERE id = $1`, p.VehicleID, *p.PrevSpotID); err != nil {
		return res, err
	}
	res.Relinked = true
	return res, touchPauseSpot(ctx, tx, *p.PrevSpotID)
}

// resizedSince tells whether the plan would draw the vehicle with another size now than when
// it gave up its spot. Of a pause that ran when the size was first noted (migration 110), the
// length, the width or both may be unknown. Such a one is not compared.
func resizedSince(ctx context.Context, tx pgx.Tx, p vehiclePause) (bool, error) {
	length, width, err := vehicleSizeOnPlan(ctx, tx, p.VehicleID)
	if err != nil {
		return false, err
	}
	other := func(now float64, then *float64) bool { return then != nil && !sameToCentimeter(now, *then) }
	return other(length, p.prevLength) || other(width, p.prevWidth), nil
}

func sameSpotID(a, b *int64) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}

// pauseTx runs write in a transaction and starts over, at most three times in
// all, while the spot it locked turns out not to be the pause's any more.
func (h *Handler) pauseTx(ctx context.Context, write func(tx pgx.Tx) error) error {
	err := pgx.BeginFunc(ctx, h.Pool, write)
	for try := 0; errors.Is(err, errPauseSpotMoved) && try < 2; try++ {
		err = pgx.BeginFunc(ctx, h.Pool, write)
	}
	if errors.Is(err, errPauseSpotMoved) {
		return errPauseRule{http.StatusConflict, "Der Platz wurde gerade geändert – bitte neu laden"}
	}
	return err
}
