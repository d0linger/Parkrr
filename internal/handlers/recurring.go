package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

// recurringSelect joins the bound vehicle (and its category) so each row carries
// a display label; vehicle_id is NULL for person-level charges.
//
// rc.paid is not read: since migration 077 the column is always false and Paid is
// derived from the per-period keys (deriveRecurring).
const recurringSelect = `SELECT rc.id, rc.person_id, rc.vehicle_id, rc.description, rc.amount, rc.period,
	rc.start_date, rc.end_date, rc.paid_periods, rc.paid_fixed, rc.created_at, rc.updated_at,
	COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, '') AS vehicle_label,
	ARRAY(SELECT s.period_key FROM invoice_source s JOIN invoices i ON i.id = s.invoice_id
	       WHERE s.kind = 'recurring' AND s.ref_id = rc.id
	         AND NOT i.canceled AND (i.total - i.paid_amount) <= 0.005) AS invoice_paid_periods,
	(SELECT jsonb_agg(jsonb_build_object('id', vp.id,
	                'from', to_char(vp.start_date, 'YYYY-MM-DD"T"00:00:00"Z"'),
	                'until', CASE WHEN vp.ended THEN to_char(vp.until, 'YYYY-MM-DD"T"00:00:00"Z"') ELSE '9999-12-31T00:00:00Z' END,
	                'planned', to_char(vp.until, 'YYYY-MM-DD"T"00:00:00"Z"'), 'ended', vp.ended, 'hold_spot', vp.hold_spot)
	                ORDER BY vp.start_date) FROM vehicle_pauses vp WHERE vp.vehicle_id = rc.vehicle_id) AS vehicle_pauses
	FROM recurring_charges rc
	LEFT JOIN vehicles v ON v.id = rc.vehicle_id
	LEFT JOIN categories cat ON cat.id = v.category_id`

// scanRecurring reads one recurring_charges row (paid_fixed as raw JSON).
func scanRecurring(row pgx.Row) (models.RecurringCharge, error) {
	var rc models.RecurringCharge
	var fixedRaw, pausesRaw []byte
	if err := row.Scan(&rc.ID, &rc.PersonID, &rc.VehicleID, &rc.Description, &rc.Amount, &rc.Period,
		&rc.StartDate, &rc.EndDate, &rc.PaidPeriods, &fixedRaw,
		&rc.CreatedAt, &rc.UpdatedAt, &rc.VehicleLabel, &rc.InvoicePaidPeriods, &pausesRaw); err != nil {
		return rc, err
	}
	// Gebundene Nebenkosten ruhen mit dem Gefährt (Ruhezeit, Entscheidung 16.10.2026).
	if len(pausesRaw) > 0 {
		if err := json.Unmarshal(pausesRaw, &rc.Pauses); err != nil {
			return rc, err
		}
	}
	if rc.PaidPeriods == nil {
		rc.PaidPeriods = []string{}
	}
	if len(fixedRaw) > 0 {
		// Never read as "nothing paid": that would bill the paid periods again.
		if err := json.Unmarshal(fixedRaw, &rc.PaidFixed); err != nil {
			return rc, err
		}
	}
	return rc, nil
}

// recurringPaidBound returns the paid euros of a vehicle-bound recurring charge:
// each elapsed sub-period counts as paid when the covering Pauschale's period for
// that sub-period is settled (or the vehicle's own paid flag is set), mirroring
// how a one-off bound charge settles via chargeSettled. A bound charge's own
// per-period flags are ignored — payment follows the Gefährt/Pauschale.
func recurringPaidBound(rc *models.RecurringCharge, agreements []models.FlatRatePeriod, vehiclePaid bool, now time.Time) float64 {
	p := rc.AsPeriod()
	var paid float64
	for key, cost := range p.ElapsedPeriodCosts(now) {
		layout := "2006-01"
		if rc.Period == models.BillingYearly {
			layout = "2006"
		}
		d, err := time.Parse(layout, key)
		if err != nil {
			continue
		}
		// The parsed date is the calendar period start (1st of month/year). For a
		// charge that begins mid-period, use its actual start so a Pauschale that
		// also begins on rc.StartDate is found active for that first period.
		if d.Before(rc.StartDate) {
			d = rc.StartDate
		}
		if chargeSettled(agreements, rc.VehicleID, d, false, vehiclePaid) {
			paid += cost
		}
	}
	return round2(paid)
}

// deriveRecurring fills the derived accrual/settlement fields as of now. A bound
// charge is settled via its Gefährt/Pauschale; a person-level one via its own
// per-period flags.
func deriveRecurring(rc *models.RecurringCharge, now time.Time) {
	p := rc.AsPeriod()
	rc.Accrued = round2(p.AccruedAsOf(now))
	rc.PeriodCosts = p.ElapsedPeriodCosts(now)
	// Settled must match how the charge is actually billed and balanced — Option A:
	// its OWN per-period flags only, for bound and person-level alike. A covering
	// Pauschale does NOT settle a Nebenkosten (billing.go bills it, personPeriodPaid
	// credits it only from own flags), so a coverage-based badge would show a bound
	// charge as paid while it is still billed and owed.
	rc.Settled = p.SettledAsOf(now)
	// "bezahlt" for the master slider: every COMPLETED period is paid. The running
	// period is owed until it closes, so it neither sets nor clears this. A period
	// billed on a fully paid (non-canceled) invoice counts as paid too; open or
	// canceled invoices do not.
	if len(rc.InvoicePaidPeriods) > 0 {
		p.PaidPeriods = append(append([]string{}, rc.PaidPeriods...), rc.InvoicePaidPeriods...)
	}
	rc.Paid = p.CompletePeriodsPaid(now)
}

// ptrInt64Differs reports whether two nullable ints differ, matching SQL's
// IS DISTINCT FROM (nil vs non-nil counts as different).
func ptrInt64Differs(a, b *int64) bool {
	if a == nil || b == nil {
		return (a == nil) != (b == nil)
	}
	return *a != *b
}

// getRecurring loads one recurring charge with its derived fields.
func (h *Handler) getRecurring(ctx context.Context, id int64) (models.RecurringCharge, error) {
	rc, err := scanRecurring(h.Pool.QueryRow(ctx, recurringSelect+` WHERE rc.id=$1`, id))
	if err == nil {
		deriveRecurring(&rc, h.now())
	}
	return rc, err
}

func (h *Handler) loadRecurringCharges(ctx context.Context, personID int64, now time.Time) ([]models.RecurringCharge, error) {
	return h.loadRecurringChargesFrom(ctx, h.Pool, personID, now)
}

func (h *Handler) loadRecurringChargesFrom(ctx context.Context, q dbQuerier, personID int64, now time.Time) ([]models.RecurringCharge, error) {
	rows, err := q.Query(ctx,
		recurringSelect+` WHERE rc.person_id=$1 ORDER BY rc.start_date DESC, rc.id DESC`, personID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []models.RecurringCharge{}
	for rows.Next() {
		rc, serr := scanRecurring(rows)
		if serr != nil {
			return nil, serr
		}
		deriveRecurring(&rc, now)
		out = append(out, rc)
	}
	return out, rows.Err()
}

// loadAllRecurringCharges groups recurring charges by person (dashboard), settling
// bound charges via each person's agreements and the global vehicle paid map.
//
// personID = 0 laedt alle; sonst nur die dieser Person. Der Filter ist nicht bloss
// Kosmetik: outstandingByPerson ist der Pfad, den auch das oeffentliche Kundenportal
// nimmt, und der lud bisher fuer die Auskunft ueber EINE Person saemtliche
// wiederkehrenden Posten des Betriebs (Hundert 36).
func (h *Handler) loadAllRecurringCharges(ctx context.Context, now time.Time, personID int64) (map[int64][]models.RecurringCharge, error) {
	q := recurringSelect
	var args []any
	if personID != 0 {
		q += ` WHERE rc.person_id = $1`
		args = append(args, personID)
	}
	rows, err := h.Pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]models.RecurringCharge{}
	for rows.Next() {
		rc, serr := scanRecurring(rows)
		if serr != nil {
			return nil, serr
		}
		deriveRecurring(&rc, now)
		out[rc.PersonID] = append(out[rc.PersonID], rc)
	}
	return out, rows.Err()
}

// recurringMonthly returns the recurring charges' accrual per calendar month of
// the given year (index 0 = January), capped at now for the current year.
func recurringMonthly(list []models.RecurringCharge, year int, now time.Time) []float64 {
	out := make([]float64, 12)
	until := models.DayAfter(now)
	for i := range list {
		p := list[i].AsPeriod()
		for m := 0; m < 12; m++ {
			mStart := time.Date(year, time.Month(m+1), 1, 0, 0, 0, 0, time.UTC)
			mEnd := mStart.AddDate(0, 1, 0)
			if mEnd.After(until) {
				mEnd = until
			}
			if mEnd.After(mStart) {
				out[m] += p.CostInRange(mStart, mEnd)
			}
		}
	}
	return out
}

// recurringSums returns the accrued and paid totals (euros) of a person's
// recurring charges as of now, reusing the flat-rate period math. A bound charge
// is settled via its Gefährt/Pauschale; a person-level one via its own flags.
func recurringSums(list []models.RecurringCharge, agreements []models.FlatRatePeriod, vehPaid map[int64]bool, now time.Time) (accrued, paid float64) {
	until := models.DayAfter(now)
	for i := range list {
		rc := &list[i]
		p := rc.AsPeriod()
		accrued += p.CostInRange(p.StartDate, until)
		if rc.VehicleID != nil {
			paid += recurringPaidBound(rc, agreements, vehPaid[*rc.VehicleID], now)
		} else {
			paid += float64(p.PaidCentsInRange(p.StartDate, until)) / 100
		}
	}
	return round2(accrued), round2(paid)
}

// ListRecurringCharges returns a person's recurring charges.
func (h *Handler) ListRecurringCharges(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// Settlement is derived from each charge's own per-period flags (Option A), so
	// no agreements/vehicles load is needed here.
	list, err := h.loadRecurringCharges(r.Context(), id, h.now())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, list)
}

type recurringRequest struct {
	Description string   `json:"description"`
	Amount      *float64 `json:"amount"`
	Period      string   `json:"period"`
	StartDate   string   `json:"start_date"`
	EndDate     *string  `json:"end_date"`
	VehicleID   *int64   `json:"vehicle_id"` // optional binding to a Gefährt
}

// vehicleBelongsTo reports a 400 reason if the bound vehicle does not belong to
// personID (or does not exist); empty when valid or unbound. A non-nil error is a
// 500.
func (h *Handler) vehicleBelongsTo(ctx context.Context, vehicleID *int64, personID int64) (string, error) {
	return vehicleBelongsToFrom(ctx, h.Pool, vehicleID, personID)
}

func vehicleBelongsToFrom(ctx context.Context, q rowQuerier, vehicleID *int64, personID int64) (string, error) {
	if vehicleID == nil {
		return "", nil
	}
	var owner int64
	err := q.QueryRow(ctx, `SELECT person_id FROM vehicles WHERE id=$1`, *vehicleID).Scan(&owner)
	if err == pgx.ErrNoRows || (err == nil && owner != personID) {
		return "vehicle does not belong to that person", nil
	}
	if err != nil {
		return "", err
	}
	return "", nil
}

// parse validates and normalizes a recurring-charge request.
func (req *recurringRequest) parse() (desc, period string, amount float64, start time.Time, end *time.Time, msg string) {
	desc = trim(req.Description)
	if desc == "" {
		return "", "", 0, time.Time{}, nil, "description is required"
	}
	if !validNameLength(desc) {
		return "", "", 0, time.Time{}, nil, "description is too long"
	}
	if req.Amount == nil || *req.Amount < 0 {
		return "", "", 0, time.Time{}, nil, "amount must not be negative"
	}
	if *req.Amount > maxMoneyAmount {
		return "", "", 0, time.Time{}, nil, "amount is out of range"
	}
	switch req.Period {
	case models.BillingMonthly, models.BillingYearly:
		period = req.Period
	default:
		return "", "", 0, time.Time{}, nil, "period must be monthly or yearly"
	}
	if !validDateLength(trim(req.StartDate)) {
		return "", "", 0, time.Time{}, nil, "start_date is too long"
	}
	s, err := time.Parse(dateLayout, trim(req.StartDate))
	if err != nil {
		return "", "", 0, time.Time{}, nil, "start_date must be YYYY-MM-DD"
	}
	start = s
	if req.EndDate != nil && trim(*req.EndDate) != "" {
		if !validDateLength(trim(*req.EndDate)) {
			return "", "", 0, time.Time{}, nil, "end_date is too long"
		}
		e, eerr := time.Parse(dateLayout, trim(*req.EndDate))
		if eerr != nil {
			return "", "", 0, time.Time{}, nil, "end_date must be YYYY-MM-DD"
		}
		if !e.After(start) {
			return "", "", 0, time.Time{}, nil, "end_date must be after start_date"
		}
		end = &e
	}
	return desc, period, *req.Amount, start, end, ""
}

// CreateRecurringCharge adds a recurring extra cost for a person.
func (h *Handler) CreateRecurringCharge(w http.ResponseWriter, r *http.Request) {
	personID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req recurringRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	desc, period, amount, start, end, msg := req.parse()
	if msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	if badMsg, verr := h.vehicleBelongsTo(r.Context(), req.VehicleID, personID); verr != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	} else if badMsg != "" {
		writeError(w, http.StatusBadRequest, badMsg)
		return
	}
	// Optional Idempotency-Key (WEB-02): a retry with the same key returns the
	// first Nebenkosten instead of creating a duplicate; the same key with a
	// different request is a 409. Without the header nothing changes.
	var endStr string
	if end != nil {
		endStr = end.Format(dateLayout)
	}
	idem, ok := idempotencyFor(w, r, struct {
		Endpoint    string  `json:"endpoint"`
		PersonID    int64   `json:"person_id"`
		VehicleID   *int64  `json:"vehicle_id"`
		Description string  `json:"description"`
		Amount      float64 `json:"amount"`
		Period      string  `json:"period"`
		StartDate   string  `json:"start_date"`
		EndDate     string  `json:"end_date"`
	}{"recurring", personID, req.VehicleID, desc, amount, period, start.Format(dateLayout), endStr})
	if !ok {
		return
	}
	var id int64
	var err error
	// The charge and its audit row commit together (BAO §131): a failed audit
	// write rolls the charge back instead of leaving it without a trail.
	insertAudited := func(sql string, args ...any) error {
		return pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), sql, args...).Scan(&id); err != nil {
				return err
			}
			return h.auditCreatedTx(r.Context(), tx, r, "recurring_charge", id, "added recurring cost "+desc, map[string]any{
				"description": desc, "amount": amount, "period": period,
				"start_date": start.Format("2006-01-02"), "person_id": personID,
			})
		})
	}
	if idem.key == "" {
		err = insertAudited(
			`INSERT INTO recurring_charges (person_id, vehicle_id, description, amount, period, start_date, end_date)
			 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
			personID, req.VehicleID, desc, amount, period, start, end)
	} else {
		if prior, found, lerr := idempotentRowID(r.Context(), h.Pool, recurringIdempotencyLookup, idem); lerr != nil {
			writeIdempotencyError(w, lerr)
			return
		} else if found {
			writeIdempotentReplay(w, prior)
			return
		}
		err = insertAudited(
			`INSERT INTO recurring_charges (person_id, vehicle_id, description, amount, period, start_date, end_date,
			        idempotency_actor, idempotency_key, request_fingerprint)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
			 ON CONFLICT (COALESCE(idempotency_actor, 0), idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
			 RETURNING id`,
			personID, req.VehicleID, desc, amount, period, start, end, idem.actor, idem.key, idem.fingerprint)
		if errors.Is(err, pgx.ErrNoRows) {
			// A concurrent request with the same key won: replay its row.
			prior, found, lerr := idempotentRowID(r.Context(), h.Pool, recurringIdempotencyLookup, idem)
			if lerr != nil || !found {
				writeIdempotencyError(w, lerr)
				return
			}
			writeIdempotentReplay(w, prior)
			return
		}
	}
	if err != nil {
		if isForeignKeyViolation(err) {
			writeError(w, http.StatusBadRequest, "person or vehicle does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create recurring charge")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int64{"id": id})
}

// UpdateRecurringCharge edits a recurring charge's terms. Changing the vehicle
// binding resets the payment state (a bound charge settles via its Gefährt, so
// its own flags would be meaningless / stale after the binding changes).
func (h *Handler) UpdateRecurringCharge(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req recurringRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	desc, period, amount, start, end, msg := req.parse()
	if msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		serverError(w, r, "could not update recurring charge", err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	if !lockFinancialSource(w, r, tx, "recurring", id, 0) {
		return
	}
	existing, gerr := scanRecurring(tx.QueryRow(r.Context(), recurringSelect+` WHERE rc.id=$1`, id))
	if gerr == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	if gerr != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if badMsg, verr := vehicleBelongsToFrom(r.Context(), tx, req.VehicleID, existing.PersonID); verr != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	} else if badMsg != "" {
		writeError(w, http.StatusBadRequest, badMsg)
		return
	}
	// Once a period of this charge is invoiced, its billing-defining fields are
	if err := h.guardInvoicedPartialExtension(r.Context(), tx, "recurring", id, existing.EndDate, end, existing.Period); err != nil {
		if !writeSettlementConflict(w, err) {
			serverError(w, r, "could not check billed period end", err)
		}
		return
	}
	// frozen: changing period/start/amount would desync the period-keyed
	// invoice_source lock (re-billing an already-invoiced span) or make the balance
	// disagree with the issued document. end_date may extend but must not RETRACT
	// below an invoiced period (that drops it from accrual while its payment stays).
	retract, rerr := h.endDateRetractsBelowInvoiced(r.Context(), tx, "recurring", id, end)
	if rerr != nil {
		writeError(w, http.StatusInternalServerError, "could not check invoices")
		return
	}
	if period != existing.Period || !start.Equal(existing.StartDate) || amount != existing.Amount || retract {
		if inv, ierr := h.refInvoiced(r.Context(), tx, "recurring", id); ierr != nil {
			writeError(w, http.StatusInternalServerError, "could not check invoices")
			return
		} else if inv {
			writeError(w, http.StatusConflict, "Nebenkosten sind fakturiert – Betrag/Zeitraum nicht änderbar (Storno über die Rechnung)")
			return
		}
		// Paid periods without an invoice (slider settlement, allocations, a
		// settling payment) lock the definition just as an invoice does: a new
		// amount or period would silently reprice what the customer already paid
		// (agreements refuse the same, errAgreementSettled).
		locked, lerr := h.refFinanciallyLocked(r.Context(), tx, "recurring", id)
		if lerr != nil {
			writeError(w, http.StatusInternalServerError, "could not check payments")
			return
		}
		if locked || existing.Paid || len(existing.PaidPeriods) > 0 || len(existing.PaidFixed) > 0 {
			writeError(w, http.StatusConflict, "Nebenkosten haben bezahlte Perioden – Betrag/Zeitraum nicht änderbar (erst offen stellen)")
			return
		}
	}
	// An end-date edit alone passes the block above, but it can still reprice a
	// settled period: lengthening a paid partial last period, or cutting into a
	// paid one. Extensions that only add new, unpaid periods stay possible. A period paid
	// in part is settled as well.
	settled := slices.Concat(existing.PaidPeriods, slices.Collect(maps.Keys(existing.PaidFixed)))
	if endDateRepricesPaidPeriod(existing.EndDate, end, existing.Period, settled) {
		writeError(w, http.StatusConflict, "Nebenkosten haben bezahlte Perioden – das Ende darf keine bezahlte Periode verändern (erst offen stellen)")
		return
	}
	// Re-binding (person-level ↔ vehicle, or to a different vehicle) wipes the
	// per-period settlement flags — for a person-level charge those flags are the
	// ONLY record that its periods were paid. Refuse while any settlement exists so
	// already-paid periods can't silently reopen and re-bill the customer (A2-4).
	// An invoice or a payment holds the binding too: a bound charge rests with its
	// vehicle, so another vehicle can change the cost of a period already billed.
	if ptrInt64Differs(existing.VehicleID, req.VehicleID) {
		locked, lerr := h.refFinanciallyLocked(r.Context(), tx, "recurring", id)
		if lerr != nil {
			serverError(w, r, "could not check invoices", lerr)
			return
		}
		if locked || existing.Paid || len(existing.PaidPeriods) > 0 || len(existing.PaidFixed) > 0 {
			writeError(w, http.StatusConflict, "Nebenkosten haben fakturierte oder bezahlte Perioden – Bindung nicht änderbar (erst Rechnung stornieren oder offen stellen)")
			return
		}
	}
	ct, err := tx.Exec(r.Context(),
		`UPDATE recurring_charges SET description=$1, amount=$2, period=$3, start_date=$4, end_date=$5,
		        vehicle_id=$6,
		        paid = CASE WHEN vehicle_id IS DISTINCT FROM $6 THEN false ELSE paid END,
		        paid_periods = CASE WHEN vehicle_id IS DISTINCT FROM $6 THEN '{}'::text[] ELSE paid_periods END,
		        paid_fixed = CASE WHEN vehicle_id IS DISTINCT FROM $6 THEN '{}'::jsonb ELSE paid_fixed END,
		        updated_at=now() WHERE id=$7`,
		desc, amount, period, start, end, req.VehicleID, id)
	if err != nil {
		if isForeignKeyViolation(err) {
			writeError(w, http.StatusBadRequest, "vehicle does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update recurring charge")
		return
	}
	if ct.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	// `existing` was already loaded above for the settlement checks, so the
	// before/after diff costs nothing extra. Only the billing-defining fields are
	// compared — the paid_* arrays are settlement state, not an edit.
	type recAudit struct {
		Description string  `json:"description"`
		Amount      float64 `json:"amount"`
		Period      string  `json:"period"`
		StartDate   string  `json:"start_date"`
		EndDate     string  `json:"end_date"`
		VehicleID   *int64  `json:"vehicle_id"`
	}
	dateOrEmpty := func(t *time.Time) string {
		if t == nil {
			return ""
		}
		return t.Format("2006-01-02")
	}
	if err := h.auditChangeTx(r.Context(), tx, r, "update", "recurring_charge", id, "updated recurring cost "+desc, diffFields(
		recAudit{existing.Description, existing.Amount, existing.Period,
			existing.StartDate.Format("2006-01-02"), dateOrEmpty(existing.EndDate), existing.VehicleID},
		recAudit{desc, amount, period, start.Format("2006-01-02"), dateOrEmpty(end), req.VehicleID})); err != nil {
		serverError(w, r, "could not audit recurring charge", err)
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		serverError(w, r, "could not update recurring charge", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DeleteRecurringCharge removes a recurring charge.
func (h *Handler) DeleteRecurringCharge(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// An invoiced recurring charge must not be deleted: it would orphan the
	// invoice_source lock and sever the invoice→source trail (BAO reconstruction).
	if inv, err := h.refInvoiced(r.Context(), h.Pool, "recurring", id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not check invoices")
		return
	} else if inv {
		writeError(w, http.StatusConflict, "Nebenkosten sind fakturiert – nicht löschbar (Storno über die Rechnung)")
		return
	}
	// Keep the source whenever it has receipt history; deleting it must not
	// erase money-in or leave receipts without their original source.
	// Keep what was removed: a money position must stay reconstructable afterwards.
	var affected int64
	var delDesc, delPeriod string
	var delAmount float64
	var delPerson int64
	txErr := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		if err := lockFinancialSourceTx(r.Context(), tx, "recurring", id, 0); err != nil {
			return err
		}
		if invoiced, err := h.refInvoiced(r.Context(), tx, "recurring", id); err != nil {
			return err
		} else if invoiced {
			return &settlementConflictError{msg: "Nebenkosten sind fakturiert – nicht löschbar (Storno über die Rechnung)"}
		}
		if err := clearRecurringSettlementTx(r.Context(), tx, h.now(), id); err != nil {
			return err
		}
		if err := tx.QueryRow(r.Context(),
			`DELETE FROM recurring_charges WHERE id=$1
			 RETURNING description, amount, period, person_id`, id).
			Scan(&delDesc, &delAmount, &delPeriod, &delPerson); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				affected = 0
				return nil // not found — reported outside the tx
			}
			return err
		}
		affected = 1
		return h.auditDeletedTx(r.Context(), tx, r, "recurring_charge", id, "deleted recurring cost "+delDesc, map[string]any{
			"description": delDesc, "amount": delAmount, "period": delPeriod, "person_id": delPerson,
		})
	})
	if writeSettlementConflict(w, txErr) {
		return
	}
	if errors.Is(txErr, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	if txErr != nil {
		writeError(w, http.StatusInternalServerError, "could not delete recurring charge")
		return
	}
	if affected == 0 {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// SetRecurringChargePaid is the Nebenkosten master slider. "bezahlt" settles every
// period that is COMPLETE right now — each gets its whole-period key and a real
// Zahlungseingang — and nothing else: the running period and every later period
// stay owed and are invoiced once they close (BIL-01). There is no sticky master
// flag any more; the "paid" the API reports is derived from the keys, so it turns
// back to "offen" by itself when the next period completes unpaid. "offen" resets
// the per-period state. Periods billed by an active invoice are settled through
// that invoice and are left untouched in both directions.
func (h *Handler) SetRecurringChargePaid(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Paid bool `json:"paid"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	ctx := r.Context()
	createdBy := createdByFrom(ctx)
	pre, err := h.getRecurring(ctx, id)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update recurring charge")
		return
	}
	verb := "recurring marked open"
	if req.Paid {
		verb = "recurring marked paid"
	}
	txErr := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		// Same per-person lock CreateInvoice holds, taken BEFORE reading the invoice
		// locks: an invoice and this settlement can no longer both claim a period
		// (BIL-05). Then re-read the charge under its row lock.
		if err := lockInvoicePersonTx(ctx, tx, pre.PersonID); err != nil {
			return err
		}
		rc, err := scanRecurring(tx.QueryRow(ctx, recurringSelect+` WHERE rc.id=$1 FOR UPDATE OF rc`, id))
		if err != nil {
			return err
		}
		locked, err := h.lockedPositionsFrom(ctx, tx, rc.PersonID)
		if err != nil {
			return err
		}
		isLocked := func(key string) bool { return locked[lockKey("recurring", id, key)] }
		now := h.now() // after the lock: which periods are over is decided once
		p := rc.AsPeriod()
		fixed := map[string]float64{}
		for k, v := range rc.PaidFixed {
			fixed[k] = v
		}
		periods := []string{}
		if req.Paid {
			periods = append(periods, rc.PaidPeriods...)
			paidSet := periodKeySet(rc.PaidPeriods)
			complete, eligible := 0, 0
			for _, per := range p.ElapsedPeriodsDetailed(now) {
				if !per.Complete {
					continue // running period: never settled by the master slider
				}
				complete++
				if isLocked(per.Key) {
					continue // settled through its invoice
				}
				eligible++
				if paidSet[per.Key] {
					continue // already paid in full
				}
				periods = append(periods, per.Key)
				delete(fixed, per.Key)
				if err := recordPeriodPaymentTx(ctx, tx, now, rc.PersonID, "recurring", id, per.Key, per.Cost, createdBy); err != nil {
					return err
				}
			}
			if complete == 0 {
				return &settlementConflictError{"Nebenkosten haben noch keine abgeschlossene Periode – die laufende Periode einzeln unter „Zahlung je Zeitraum“ erfassen"}
			}
			if eligible == 0 {
				return &settlementConflictError{"Perioden sind fakturiert – über die Rechnung begleichen"}
			}
		} else {
			// Reset: only the invoiced periods keep their state (a fixed partial the
			// invoice billed around is real money); everything else reopens.
			for _, k := range rc.PaidPeriods {
				if isLocked(k) {
					periods = append(periods, k)
				}
			}
			for k := range fixed {
				if !isLocked(k) {
					delete(fixed, k)
				}
			}
			if err := preservePeriodPaymentHistoryTx(ctx, tx, now, "recurring", id); err != nil {
				return err
			}
		}
		fixedJSON, err := json.Marshal(fixed)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE recurring_charges SET paid=false, paid_periods=$1, paid_fixed=$2, updated_at=now() WHERE id=$3`,
			periods, string(fixedJSON), id); err != nil {
			return err
		}
		// Audit in the tx: the settlement change and its trail commit together (C7).
		// The old value is the derived state the slider showed.
		return h.auditChangeTx(ctx, tx, r, "update", "recurring_charge", id, verb,
			diffFields(map[string]any{"paid": pre.Paid}, map[string]any{"paid": req.Paid}))
	})
	var conflict *settlementConflictError
	if errors.As(txErr, &conflict) {
		writeError(w, http.StatusConflict, conflict.msg)
		return
	}
	if txErr != nil {
		writeError(w, http.StatusInternalServerError, "could not update recurring charge")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// clearRecurringSettlementTx refuses source deletion when a period has receipts,
// including reversed history, or a mark whose payment is due or missing in a closed
// tax year. No accounting evidence is removed by this helper.
func clearRecurringSettlementTx(ctx context.Context, tx pgx.Tx, now time.Time, id int64) error {
	return preservePeriodPaymentHistoryTx(ctx, tx, now, "recurring", id)
}

// badPeriodError is a request for a period that the stored terms do not allow.
type badPeriodError struct{ msg string }

func (e *badPeriodError) Error() string { return e.msg }

// SetRecurringChargePeriodPaid settles a single elapsed sub-period: a whole
// period (amount omitted) or a fixed partial amount, mirroring the agreements.
func (h *Handler) SetRecurringChargePeriodPaid(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		PeriodKey string   `json:"period_key"`
		Paid      bool     `json:"paid"`
		Amount    *float64 `json:"amount"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	// A fixed partial payment must be positive and in range; a whole-period
	// prepayment omits it.
	if req.Paid && req.Amount != nil && (*req.Amount <= 0 || *req.Amount > maxMoneyAmount) {
		writeError(w, http.StatusBadRequest, "amount is out of range")
		return
	}
	rc, err := h.getRecurring(r.Context(), id)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// Serialize the read-modify-write of the whole paid_periods/paid_fixed columns
	// under FOR UPDATE (the agreement path is already tx-guarded); otherwise two
	// concurrent per-period settlements clobber each other and lose one.
	txErr := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		// An invoiced period is settled through the invoice, not the per-period flag.
		// Block BOTH directions: marking would double-credit once the invoice is
		// Storno'd; UNmarking would drop a fixed partial the invoice already billed
		// around (open = cost − partial), leaving a phantom debt equal to the partial.
		// Checked inside the tx under CreateInvoice's per-person lock, so a
		// concurrent invoice cannot claim the period between check and write (BIL-05).
		if err := lockInvoicePersonTx(r.Context(), tx, rc.PersonID); err != nil {
			return err
		}
		if inv, err := periodInvoicedTx(r.Context(), tx, "recurring", id, req.PeriodKey); err != nil {
			return err
		} else if inv {
			return &settlementConflictError{"Periode ist fakturiert – über die Rechnung begleichen"}
		}
		// Read the terms again: an edit that held the lock may have moved the start.
		var err error
		if rc, err = scanRecurring(tx.QueryRow(r.Context(), recurringSelect+` WHERE rc.id=$1 FOR UPDATE OF rc`, id)); err != nil {
			return err
		}
		now := h.now() // after the lock: the day on which the request is accepted
		p := rc.AsPeriod()
		// Only periods that have begun can be paid (guards against bogus keys).
		if !slices.Contains(p.ElapsedPeriodKeys(now), req.PeriodKey) {
			return &badPeriodError{"invalid period"}
		}
		// Cap a fixed partial at the period's cost (see the agreement path) — a mistyped
		// Teilbetrag must not become a silent overpayment; a real prepayment is a regular
		// Zahlung.
		if req.Paid && req.Amount != nil {
			if cost, ok := periodCostForKey(p, req.PeriodKey, now); ok && *req.Amount > cost+0.005 {
				return &badPeriodError{"Teilbetrag übersteigt die Periodenkosten – für eine Vorauszahlung eine reguläre Zahlung erfassen"}
			}
		}
		var periodsRaw []string
		var fixedRaw []byte
		if err := tx.QueryRow(r.Context(),
			`SELECT paid_periods, paid_fixed FROM recurring_charges WHERE id=$1 FOR UPDATE`, id).
			Scan(&periodsRaw, &fixedRaw); err != nil {
			return err
		}
		fixed := map[string]float64{}
		if len(fixedRaw) > 0 {
			// Fail the tx on malformed paid_fixed rather than silently proceeding with
			// an empty map, which would wipe the other periods' recorded partials.
			if err := json.Unmarshal(fixedRaw, &fixed); err != nil {
				return err
			}
		}
		periods := removeString(periodsRaw, req.PeriodKey)
		delete(fixed, req.PeriodKey)
		if req.Paid {
			if req.Amount == nil {
				periods = append(periods, req.PeriodKey) // whole period prepaid
			} else {
				fixed[req.PeriodKey] = *req.Amount // fixed partial (validated > 0 above)
			}
		}
		// Book/remove the real Zahlungseingang mirroring the off-book flag (Fix 1): a
		// completed whole period or an explicit partial becomes a payments row; a
		// toggle-off now preserves it by rejecting the reset. The off-book credit
		// skips periods with such a payment,
		// so the balance never double-counts. Before the flags change: a mark that is
		// cleared or replaced may have to stay.
		if req.Paid {
			if amt, ok := periodPaymentAmount(rc.AsPeriod(), req.PeriodKey, req.Amount, now); ok {
				if err := recordPeriodPaymentTx(r.Context(), tx, now, rc.PersonID, "recurring", id, req.PeriodKey, amt, createdByFrom(r.Context())); err != nil {
					return err
				}
			} else if err := acceptPrepaidMarkTx(r.Context(), tx, "recurring", id, req.PeriodKey, now); err != nil {
				return err
			}
		} else if err := deletePeriodPaymentTx(r.Context(), tx, now, "recurring", id, req.PeriodKey); err != nil {
			return err
		}
		fixedJSON, _ := json.Marshal(fixed)
		if _, err := tx.Exec(r.Context(),
			`UPDATE recurring_charges SET paid_periods=$1, paid_fixed=$2, updated_at=now() WHERE id=$3`,
			periods, string(fixedJSON), id); err != nil {
			return err
		}
		return h.auditChangeTx(r.Context(), tx, r, "update", "recurring_charge", id,
			"Nebenkosten-Periode "+req.PeriodKey+": "+periodPaidAuditState(req.Paid, req.Amount),
			auditSnapshot(map[string]any{"period": req.PeriodKey, "paid": req.Paid, "marked_on": now.Format(dateLayout)}))
	})
	var bad *badPeriodError
	if errors.As(txErr, &bad) {
		writeError(w, http.StatusBadRequest, bad.msg)
		return
	}
	if errors.Is(txErr, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "recurring charge not found")
		return
	}
	var conflict *settlementConflictError
	if errors.As(txErr, &conflict) {
		writeError(w, http.StatusConflict, conflict.msg)
		return
	}
	if txErr != nil {
		writeError(w, http.StatusInternalServerError, "could not update recurring charge")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// removeString returns s without any elements equal to v (order preserved).
func removeString(s []string, v string) []string {
	out := make([]string, 0, len(s))
	for _, x := range s {
		if x != v {
			out = append(out, x)
		}
	}
	return out
}

// endDateRepricesPaidPeriod reports whether moving a recurring charge's end date
// from oldEnd to newEnd (inclusive; nil = open-ended) changes the cost of a period
// already marked paid: the new end falls before the end of a paid period, or the
// old end cut a paid period short and the new end lengthens it.
func endDateRepricesPaidPeriod(oldEnd, newEnd *time.Time, period string, paid []string) bool {
	if len(paid) == 0 || (period != "monthly" && period != "yearly") {
		return false
	}
	if (oldEnd == nil) == (newEnd == nil) && (oldEnd == nil || sameTaxDay(*oldEnd, *newEnd)) {
		return false
	}
	keys := periodKeySet(paid)
	if newEnd != nil {
		for k := range keys {
			if end := periodKeyEnd(k); !end.IsZero() && newEnd.AddDate(0, 0, 1).Before(end) {
				return true
			}
		}
	}
	if oldEnd != nil && (newEnd == nil || newEnd.After(*oldEnd)) {
		key := oldEnd.Format("2006-01")
		lastDay := time.Date(oldEnd.Year(), oldEnd.Month()+1, 0, 0, 0, 0, 0, time.UTC)
		if period == "yearly" {
			key = oldEnd.Format("2006")
			lastDay = time.Date(oldEnd.Year(), 12, 31, 0, 0, 0, 0, time.UTC)
		}
		if keys[key] && !sameTaxDay(*oldEnd, lastDay) {
			return true
		}
	}
	return false
}
