package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

// ---------- Service catalog ----------

// ListServiceTypes returns the catalog of chargeable extra services.
func (h *Handler) ListServiceTypes(w http.ResponseWriter, r *http.Request) {
	rows, err := h.Pool.Query(r.Context(),
		`SELECT id, name, default_amount, archived, created_at, updated_at
		 FROM service_types ORDER BY archived, name`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()
	out := []models.ServiceType{}
	for rows.Next() {
		var s models.ServiceType
		if err := rows.Scan(&s.ID, &s.Name, &s.DefaultAmount, &s.Archived, &s.CreatedAt, &s.UpdatedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		if hallStaff(r) { // Ausbau 35: keine Beträge für den Hallendienst
			s.DefaultAmount = 0
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

type serviceTypeRequest struct {
	Name          string  `json:"name"`
	DefaultAmount float64 `json:"default_amount"`
}

// CreateServiceType adds a catalog entry (admin only).
func (h *Handler) CreateServiceType(w http.ResponseWriter, r *http.Request) {
	var req serviceTypeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	if req.DefaultAmount < 0 || req.DefaultAmount > maxMoneyAmount {
		writeError(w, http.StatusBadRequest, "Betrag muss zwischen 0 und dem Höchstbetrag liegen")
		return
	}
	var id int64
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create charge")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	err = tx.QueryRow(r.Context(),
		`INSERT INTO service_types (name, default_amount) VALUES ($1,$2) RETURNING id`,
		req.Name, req.DefaultAmount).Scan(&id)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a service with that name already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create service")
		return
	}
	if err := h.auditCreatedTx(r.Context(), tx, r, "service_type", id, "created service "+req.Name,
		map[string]any{"name": req.Name, "default_amount": req.DefaultAmount}); err != nil {
		writeError(w, http.StatusInternalServerError, "could not create service")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not create service")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int64{"id": id})
}

// UpdateServiceType edits a catalog entry (admin only).
func (h *Handler) UpdateServiceType(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req serviceTypeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	if req.DefaultAmount < 0 || req.DefaultAmount > maxMoneyAmount {
		writeError(w, http.StatusBadRequest, "Betrag muss zwischen 0 und dem Höchstbetrag liegen")
		return
	}
	var prev serviceTypeRequest
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT name, default_amount FROM service_types WHERE id=$3)
		 UPDATE service_types SET name=$1, default_amount=$2, updated_at=now() WHERE id=$3
		 RETURNING (SELECT name FROM prev), (SELECT default_amount FROM prev)`,
		req.Name, req.DefaultAmount, id).Scan(&prev.Name, &prev.DefaultAmount)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "service not found")
			return
		}
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a service with that name already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update service")
		return
	}
	h.auditChange(r, "update", "service_type", id, "updated service "+req.Name, diffFields(prev, req))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DeleteServiceType removes a catalog entry (admin only).
func (h *Handler) DeleteServiceType(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var delName string
	var delAmount float64
	err := h.Pool.QueryRow(r.Context(),
		`DELETE FROM service_types WHERE id=$1 RETURNING name, default_amount`, id).Scan(&delName, &delAmount)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "service not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete service")
		return
	}
	h.auditDeleted(r, "service_type", id, "deleted service "+delName,
		map[string]any{"name": delName, "default_amount": delAmount})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// SetServiceArchived archives/reactivates a catalog service. Archived services
// drop out of the "Aus Katalog" picker; existing charges are snapshots.
func (h *Handler) SetServiceArchived(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Archived bool `json:"archived"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var prevArchived bool
	var name string
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT archived, name FROM service_types WHERE id=$2)
		 UPDATE service_types SET archived=$1, updated_at=now() WHERE id=$2
		 RETURNING (SELECT archived FROM prev), (SELECT name FROM prev)`,
		req.Archived, id).Scan(&prevArchived, &name)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "service not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update service")
		return
	}
	verb := "reactivated service"
	if req.Archived {
		verb = "archived service"
	}
	// Name the object, not just its id, so the trail stays readable.
	h.auditChange(r, "update", "service_type", id, verb+" "+name,
		diffFields(map[string]any{"archived": prevArchived}, map[string]any{"archived": req.Archived}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// ---------- Charges ----------

// ListCharges returns charges, optionally filtered by ?person_id=.
func (h *Handler) ListCharges(w http.ResponseWriter, r *http.Request) {
	var (
		rows pgx.Rows
		err  error
	)
	base := `SELECT c.id, c.person_id, c.vehicle_id, c.description, c.amount, c.quantity,
	                c.charged_on, c.created_at, trim(pe.first_name || ' ' || pe.last_name),
	                c.paid, COALESCE(v.paid, false),
	                COALESCE(NULLIF(v.label, ''), NULLIF(v.license_plate, ''), cat.name, '')
	         FROM charges c
	         JOIN persons pe ON pe.id = c.person_id
	         LEFT JOIN vehicles v ON v.id = c.vehicle_id
	         LEFT JOIN categories cat ON cat.id = v.category_id`
	limit, offset := pageParams(r, 1000, 1000)
	if raw := r.URL.Query().Get("person_id"); raw != "" {
		if !validNumericParamLength(raw) {
			writeError(w, http.StatusBadRequest, "person_id is too long")
			return
		}
		pid, perr := strconv.ParseInt(raw, 10, 64)
		if perr != nil || pid <= 0 {
			writeError(w, http.StatusBadRequest, "invalid person_id")
			return
		}
		// X-Total-Count: siehe ListVehicles/ListPersons — ohne ihn sieht eine bei 1000
		// abgeschnittene Liste aus wie eine vollständige (Hundert UX-53).
		h.totalCount(w, r.Context(), `SELECT count(*) FROM charges WHERE person_id=$1`, pid)
		rows, err = h.Pool.Query(r.Context(),
			base+` WHERE c.person_id=$1 ORDER BY c.charged_on DESC, c.id DESC LIMIT $2 OFFSET $3`, pid, limit, offset)
	} else {
		h.totalCount(w, r.Context(), `SELECT count(*) FROM charges`)
		rows, err = h.Pool.Query(r.Context(),
			base+` ORDER BY c.charged_on DESC, c.id DESC LIMIT $1 OFFSET $2`, limit, offset)
	}
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	defer rows.Close()
	out := []models.Charge{}
	for rows.Next() {
		var c models.Charge
		if err := rows.Scan(&c.ID, &c.PersonID, &c.VehicleID, &c.Description, &c.Amount,
			&c.Quantity, &c.ChargedOn, &c.CreatedAt, &c.PersonName,
			&c.Paid, &c.VehiclePaid, &c.VehicleLabel); err != nil {
			serverError(w, r, "scan failed", err)
			return
		}
		c.Total = round2(c.Amount * c.Quantity)
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	rows.Close()

	// A bound Zusatzkosten is billed separately from the flat rate (Option A): a
	// covering Pauschale settles only the base rent, so it does NOT fold into the
	// charge's displayed paid state. VehiclePaid stays the vehicle's own paid flag
	// (as scanned) — the explicit settlement path — matching invoiceLines.
	if err := h.setChargeInvoiceStatus(r.Context(), out); err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// setChargeInvoiceStatus derives each charge's Invoiced / InvoiceOpen flags from the
// invoices that bill it (invoice_source, kind='charge'), the charge-level twin of
// setVehicleInvoiceStatus. A bound Zusatzkosten settled through a paid Rechnung then
// shows "bezahlt · Rechnung" instead of a stale "offen" — PayInvoices settles the
// invoice, not the underlying charge's raw flag, so the state must be derived here.
func (h *Handler) setChargeInvoiceStatus(ctx context.Context, charges []models.Charge) error {
	if len(charges) == 0 {
		return nil
	}
	ids := make([]int64, 0, len(charges))
	for i := range charges {
		ids = append(ids, charges[i].ID)
	}
	rows, err := h.Pool.Query(ctx,
		`SELECT s.ref_id, count(*) FILTER (WHERE (i.total - i.paid_amount) > 0.005) AS open_n
		   FROM invoice_source s JOIN invoices i ON i.id = s.invoice_id
		  WHERE s.kind='charge' AND NOT i.canceled AND s.ref_id = ANY($1)
		  GROUP BY s.ref_id`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	openN := map[int64]int{}
	for rows.Next() {
		var ref int64
		var n int
		if err := rows.Scan(&ref, &n); err != nil {
			return err
		}
		openN[ref] = n // presence of the key = invoiced (≥1 covering invoice)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range charges {
		if n, ok := openN[charges[i].ID]; ok {
			charges[i].Invoiced = true
			charges[i].InvoiceOpen = n > 0
		}
	}
	return nil
}

type chargeRequest struct {
	PersonID    int64   `json:"person_id"`
	VehicleID   *int64  `json:"vehicle_id"`
	Description string  `json:"description"`
	Amount      float64 `json:"amount"`
	Quantity    float64 `json:"quantity,omitempty"`
	ChargedOn   string  `json:"charged_on"`
	quantitySet bool
}

// UnmarshalJSON remembers whether quantity was omitted. An omitted quantity keeps
// the convenient default of one; an explicit zero or negative value is invalid.
func (req *chargeRequest) UnmarshalJSON(data []byte) error {
	type wire chargeRequest
	var decoded wire
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	*req = chargeRequest(decoded)
	_, req.quantitySet = fields["quantity"]
	return nil
}

// chargeChartData returns a person's one-off charges (by charge date) both per
// calendar month of the given year (index 0 = January) and summed per year, in a
// single round trip. Charges dated on or after until are excluded so future-dated
// charges don't show up before they are due, matching the rent/recurring cutoff.
func (h *Handler) chargeChartData(ctx context.Context, personID int64, year int, until time.Time) ([]float64, map[int]float64, error) {
	monthly := make([]float64, 12)
	yearly := map[int]float64{}
	rows, err := h.Pool.Query(ctx,
		`SELECT charged_on, amount*quantity FROM charges WHERE person_id=$1 AND charged_on < $2`, personID, until)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var chargedOn time.Time
		var s float64
		if err := rows.Scan(&chargedOn, &s); err != nil {
			return nil, nil, err
		}
		s = round2(s) // per-line cent rounding, consistent with the balance/invoice
		yearly[chargedOn.Year()] += s
		if chargedOn.Year() == year {
			monthly[int(chargedOn.Month())-1] += s
		}
	}
	return monthly, yearly, rows.Err()
}

// validateCharge normalizes and validates a charge request and returns the parsed
// charged_on. badMsg carries a 400 reason (empty when valid); a non-nil error
// signals a 500. A bound vehicle must belong to the same person.
func (h *Handler) validateCharge(ctx context.Context, q rowQuerier, req *chargeRequest) (time.Time, string, error) {
	req.Description = trim(req.Description)
	if req.PersonID <= 0 || req.Description == "" {
		return time.Time{}, "person_id and description are required", nil
	}
	if !validNameLength(req.Description) {
		return time.Time{}, "description is too long", nil
	}
	if !req.quantitySet {
		req.Quantity = 1
	} else if req.Quantity <= 0 {
		return time.Time{}, "quantity must be greater than 0", nil
	}
	// Bound amount and line total so out-of-range input is a clean 400 rather than a
	// NUMERIC(12,2) overflow 500 on insert.
	if req.Amount < 0 || req.Amount > maxMoneyAmount || req.Quantity > maxQuantity {
		return time.Time{}, "amount or quantity is out of range", nil
	}
	if lt := req.Amount * req.Quantity; lt > maxMoneyAmount {
		return time.Time{}, "amount × quantity exceeds the allowed maximum", nil
	}
	if req.VehicleID != nil {
		var owner int64
		err := q.QueryRow(ctx, `SELECT person_id FROM vehicles WHERE id=$1`, *req.VehicleID).Scan(&owner)
		if err == pgx.ErrNoRows || (err == nil && owner != req.PersonID) {
			return time.Time{}, "vehicle does not belong to that person", nil
		}
		if err != nil {
			return time.Time{}, "", err
		}
	}
	chargedOn := h.now()
	if trim(req.ChargedOn) != "" {
		if !validDateLength(trim(req.ChargedOn)) {
			return time.Time{}, "charged_on is too long", nil
		}
		t, perr := time.Parse(dateLayout, trim(req.ChargedOn))
		if perr != nil {
			return time.Time{}, "charged_on must be YYYY-MM-DD", nil
		}
		chargedOn = t
	}
	// Write the effective date back: an omitted charged_on defaults to today, and the
	// audit trail must log the date that was STORED, not the empty request field —
	// otherwise an update reads as "charge date cleared" on a keep-forever money row.
	req.ChargedOn = chargedOn.Format(dateLayout)
	return chargedOn, "", nil
}

// CreateCharge adds an extra line item.
func (h *Handler) CreateCharge(w http.ResponseWriter, r *http.Request) {
	var req chargeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	chargedOn, badMsg, serr := h.validateCharge(r.Context(), h.Pool, &req)
	if serr != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if badMsg != "" {
		writeError(w, http.StatusBadRequest, badMsg)
		return
	}
	// Optional Idempotency-Key (WEB-02): a retry with the same key returns the
	// first charge instead of creating a duplicate; the same key with a different
	// request is a 409. Without the header nothing changes.
	idem, ok := idempotencyFor(w, r, struct {
		Endpoint    string  `json:"endpoint"`
		PersonID    int64   `json:"person_id"`
		VehicleID   *int64  `json:"vehicle_id"`
		Description string  `json:"description"`
		Amount      float64 `json:"amount"`
		Quantity    float64 `json:"quantity"`
		ChargedOn   string  `json:"charged_on"`
	}{"charge", req.PersonID, req.VehicleID, req.Description, req.Amount, req.Quantity, req.ChargedOn})
	if !ok {
		return
	}
	if idem.key != "" {
		if prior, found, err := idempotentRowID(r.Context(), h.Pool, chargeIdempotencyLookup, idem); err != nil {
			writeIdempotencyError(w, err)
			return
		} else if found {
			writeIdempotentReplay(w, prior)
			return
		}
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create charge")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	var id int64
	if idem.key == "" {
		id, err = insertChargeTx(r.Context(), tx, req, chargedOn)
	} else {
		err = tx.QueryRow(r.Context(),
			`INSERT INTO charges (person_id, vehicle_id, description, amount, quantity, charged_on,
			        idempotency_actor, idempotency_key, request_fingerprint)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
			 ON CONFLICT (COALESCE(idempotency_actor, 0), idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
			 RETURNING id`,
			req.PersonID, req.VehicleID, req.Description, req.Amount, req.Quantity, chargedOn,
			idem.actor, idem.key, idem.fingerprint,
		).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			// A concurrent request with the same key won: replay its charge.
			_ = tx.Rollback(r.Context())
			prior, found, lerr := idempotentRowID(r.Context(), h.Pool, chargeIdempotencyLookup, idem)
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
		writeError(w, http.StatusInternalServerError, "could not create charge")
		return
	}
	if err := h.auditChargeCreation(r, tx, id, req); err != nil {
		writeError(w, http.StatusInternalServerError, "could not create charge")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not create charge")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int64{"id": id})
}

func insertChargeTx(ctx context.Context, tx pgx.Tx, req chargeRequest, chargedOn time.Time) (int64, error) {
	var id int64
	err := tx.QueryRow(ctx,
		`INSERT INTO charges (person_id, vehicle_id, description, amount, quantity, charged_on)
			 VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
		req.PersonID, req.VehicleID, req.Description, req.Amount, req.Quantity, chargedOn,
	).Scan(&id)
	return id, err
}

func (h *Handler) auditChargeCreation(r *http.Request, tx pgx.Tx, id int64, req chargeRequest) error {
	return h.auditCreatedTx(r.Context(), tx, r, "charge", id, "added charge "+req.Description, map[string]any{
		"description": req.Description, "amount": req.Amount, "quantity": req.Quantity,
		"person_id": req.PersonID, "charged_on": req.ChargedOn,
	})
}

// UpdateCharge edits an extra line item; the paid state is left unchanged.
func (h *Handler) UpdateCharge(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req chargeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	chargedOn, badMsg, serr := h.validateCharge(r.Context(), h.Pool, &req)
	if serr != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if badMsg != "" {
		writeError(w, http.StatusBadRequest, badMsg)
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update charge")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	// A charge on an issued invoice is part of an immutable document (BAO): its money
	if !lockFinancialSource(w, r, tx, "charge", id, req.PersonID) {
		return
	}
	// (amount/quantity), owner (person) or binding (vehicle) must not change out from
	// under the invoice — otherwise the live balance disagrees with what was billed and
	// paid, or the charge is re-billed under a new owner. Freeze exactly those fields
	// once invoiced (mirrors UpdateVehicle and DeleteCharge, finding H-02); cosmetic
	// edits (description/date) stay allowed. One null-safe query decides both.
	var billingChanged, chargeLocked bool
	if err := tx.QueryRow(r.Context(),
		`SELECT
		   (c.person_id IS DISTINCT FROM $2
		    OR c.vehicle_id IS DISTINCT FROM $3
		    OR c.amount   IS DISTINCT FROM $4::numeric(12,2)
		    OR c.quantity IS DISTINCT FROM $5::numeric(10,2)),
		   EXISTS(SELECT 1 FROM invoice_source s JOIN invoices i ON i.id=s.invoice_id
		           WHERE s.kind='charge' AND s.ref_id=c.id AND NOT i.canceled)
		   OR EXISTS(SELECT 1 FROM payment_allocations a JOIN payments p ON p.id=a.payment_id
		             WHERE a.kind='charge' AND a.ref_id=c.id AND NOT p.reversed)
		   OR EXISTS(SELECT 1 FROM payments p
		             WHERE p.settles_kind='charge' AND p.settles_ref=c.id AND NOT p.reversed)
		 FROM charges c WHERE c.id=$1
		 FOR UPDATE OF c`,
		id, req.PersonID, req.VehicleID, req.Amount, req.Quantity).Scan(&billingChanged, &chargeLocked); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "charge not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update charge")
		return
	}
	if billingChanged && chargeLocked {
		writeError(w, http.StatusConflict, "Zusatzkosten sind Teil einer ausgestellten Rechnung – Betrag/Menge/Person/Bindung nicht änderbar (Storno über die Rechnung).")
		return
	}
	// The own paid flag only governs standalone charges; a bound charge follows its
	// vehicle/Pauschale. So when the binding changes (bind, unbind or rebind) the
	// old flag is stale — reset it to open. Edits that keep the binding keep paid.
	// (In UPDATE, the RHS vehicle_id refers to the pre-update value.)
	// `prev` captures the pre-update row in the SAME statement, so the money diff is
	// atomic with the change (amounts must be provable after the fact).
	var prev chargeRequest
	var prevChargedOn time.Time
	err = tx.QueryRow(r.Context(),
		`WITH prev AS (SELECT person_id, vehicle_id, description, amount, quantity, charged_on
		                 FROM charges WHERE id=$7)
		 UPDATE charges SET person_id=$1, vehicle_id=$2, description=$3, amount=$4,
		        quantity=$5, charged_on=$6,
		        paid = CASE WHEN vehicle_id IS DISTINCT FROM $2 THEN false ELSE paid END
		 WHERE id=$7
		 RETURNING (SELECT person_id FROM prev), (SELECT vehicle_id FROM prev),
		           (SELECT description FROM prev), (SELECT amount FROM prev),
		           (SELECT quantity FROM prev), (SELECT charged_on FROM prev)`,
		req.PersonID, req.VehicleID, req.Description, req.Amount, req.Quantity, chargedOn, id).
		Scan(&prev.PersonID, &prev.VehicleID, &prev.Description, &prev.Amount, &prev.Quantity, &prevChargedOn)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "charge not found")
			return
		}
		if isForeignKeyViolation(err) {
			writeError(w, http.StatusBadRequest, "person or vehicle does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update charge")
		return
	}
	prev.ChargedOn = prevChargedOn.Format("2006-01-02")
	// amount/quantity are NUMERIC(12,2)/(10,2), so the UPDATE stored the rounded
	// values; audit the rounded numbers too, so the trail's "new" matches what's on
	// disk and a sub-cent-only request records no phantom change.
	audited := req
	audited.Amount = round2(req.Amount)
	audited.Quantity = round2(req.Quantity)
	if err := h.auditChangeTx(r.Context(), tx, r, "update", "charge", id,
		"updated charge "+req.Description, diffFields(prev, audited)); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update charge")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update charge")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DeleteCharge removes an extra line item.
func (h *Handler) DeleteCharge(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	if !h.deleteChargeTx(w, r, tx, id) {
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

func (h *Handler) deleteChargeTx(w http.ResponseWriter, r *http.Request, tx pgx.Tx, id int64) bool {
	var lockedID int64
	if !lockFinancialSource(w, r, tx, "charge", id, 0) {
		return false
	}
	if err := tx.QueryRow(r.Context(), `SELECT id FROM charges WHERE id=$1 FOR UPDATE`, id).Scan(&lockedID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "charge not found")
			return false
		}
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return false
	}
	if inv, ierr := h.refFinanciallyLocked(r.Context(), tx, "charge", id); ierr != nil {
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return false
	} else if inv {
		writeError(w, http.StatusConflict, "Zusatzkosten sind Teil einer ausgestellten Rechnung und können nicht gelöscht werden (Storno statt Löschen).")
		return false
	}
	// Money row: the trail must retain what was removed (amount, who, when).
	var dDesc string
	var dAmount, dQty float64
	var dPerson int64
	var dOn time.Time
	err := tx.QueryRow(r.Context(),
		`DELETE FROM charges WHERE id=$1 RETURNING description, amount, quantity, person_id, charged_on`, id).
		Scan(&dDesc, &dAmount, &dQty, &dPerson, &dOn)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "charge not found")
			return false
		}
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return false
	}
	if err := h.auditDeletedTx(r.Context(), tx, r, "charge", id, "deleted charge "+dDesc, map[string]any{
		"description": dDesc, "amount": dAmount, "quantity": dQty,
		"person_id": dPerson, "charged_on": dOn.Format("2006-01-02"),
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete charge")
		return false
	}
	return true
}

// SetChargePaid toggles a standalone charge's own paid flag. A charge bound to a
// vehicle derives its paid state from that vehicle, so the flag is ignored there.
func (h *Handler) SetChargePaid(w http.ResponseWriter, r *http.Request) {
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
	// A charge bound to a vehicle is settled via that vehicle; its own flag is
	// meaningless there. Only standalone charges carry their own paid flag.
	var personID int64
	var curPaid bool
	switch e := h.Pool.QueryRow(r.Context(),
		`SELECT person_id, paid FROM charges WHERE id=$1 AND vehicle_id IS NULL`, id).Scan(&personID, &curPaid); {
	case e == pgx.ErrNoRows:
		// Missing (404) or bound to a vehicle (409).
		var exists bool
		if h.Pool.QueryRow(r.Context(), `SELECT true FROM charges WHERE id=$1`, id).Scan(&exists) == pgx.ErrNoRows {
			writeError(w, http.StatusNotFound, "charge not found")
		} else {
			writeError(w, http.StatusConflict, "charge is settled via its vehicle")
		}
		return
	case e != nil:
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// P2.3: read the owed amount and record the auto-payment while still open,
	// then flip the flag in the same transaction. Read through tx after taking
	// the person/row locks so the amount is current without another pool connection.
	failMsg := "could not update charge"
	if err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		// CreateInvoice's per-person lock, then the state checks (BIL-05).
		if err := lockInvoicePersonTx(r.Context(), tx, personID); err != nil {
			return err
		}
		var lockedPerson int64
		var boundVehicle *int64
		if err := tx.QueryRow(r.Context(), `SELECT person_id,paid,vehicle_id FROM charges WHERE id=$1 FOR UPDATE`, id).
			Scan(&lockedPerson, &curPaid, &boundVehicle); err != nil {
			return err
		}
		if lockedPerson != personID || boundVehicle != nil {
			return &settlementConflictError{msg: "Zusatzkosten wurden zwischenzeitlich geändert – bitte neu laden"}
		}
		var amt float64
		var bound []boundCharge
		if req.Paid && !curPaid {
			var err error
			amt, bound, err = h.toggleOwedFrom(r, tx, "charge", id, personID)
			if err != nil {
				return err
			}
		}
		if req.Paid != curPaid {
			// A charge on an active invoice is settled through that invoice, in both
			// directions: "bezahlt" would book no payment (toggleOwedFrom sees nothing
			// open) yet write paid=true, so after a Storno the charge could never be
			// billed again while the balance still owed it (BIL-03).
			if inv, err := periodInvoicedTx(r.Context(), tx, "charge", id, ""); err != nil {
				return err
			} else if inv {
				return &settlementConflictError{"Zusatzkosten sind fakturiert – über die Rechnung begleichen"}
			}
		}
		if !req.Paid && curPaid {
			// Money a regular payment allocated to the charge can't be toggled away:
			// the allocation survives the flag, the charge would be billed again and
			// the charge-claim guard would refuse EVERY invoice of the person (BIL-03).
			// Reverse (storno) that payment instead.
			var manual bool
			if err := tx.QueryRow(r.Context(),
				`SELECT EXISTS(SELECT 1 FROM payment_allocations a JOIN payments p ON p.id=a.payment_id
				   WHERE a.kind='charge' AND a.ref_id=$1 AND NOT p.auto)`, id).Scan(&manual); err != nil {
				return err
			}
			if manual {
				return &settlementConflictError{"Zusatzkosten wurden über eine Zahlung beglichen – bitte die Zahlung stornieren"}
			}
		}
		if req.Paid && !curPaid {
			if err := h.syncTogglePaymentTx(r.Context(), tx, "charge", id, personID, true, amt, bound); err != nil {
				failMsg = "could not record payment"
				return err
			}
		}
		if _, err := tx.Exec(r.Context(),
			`UPDATE charges SET paid=$1 WHERE id=$2 AND vehicle_id IS NULL`, req.Paid, id); err != nil {
			return err
		}
		if !req.Paid && curPaid {
			// Don't swallow: a discarded error would leave a phantom auto-payment
			// while the charge shows open, inflating the balance.
			if err := h.syncTogglePaymentTx(r.Context(), tx, "charge", id, personID, false, 0, nil); err != nil {
				failMsg = "could not reverse payment"
				return err
			}
		}
		verb := "charge marked open"
		if req.Paid {
			verb = "charge marked paid"
		}
		// curPaid is the locked value, so the settlement diff is exact.
		return h.auditChangeTx(r.Context(), tx, r, "update", "charge", id, verb,
			diffFields(map[string]any{"paid": curPaid}, map[string]any{"paid": req.Paid}))
	}); err != nil {
		var conflict *settlementConflictError
		if errors.As(err, &conflict) {
			writeError(w, http.StatusConflict, conflict.msg)
			return
		}
		if writeSettlementConflict(w, err) {
			return
		}
		writeError(w, http.StatusInternalServerError, failMsg)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
