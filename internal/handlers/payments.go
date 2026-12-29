package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// maxMoneyAmount is the upper bound for a single money value. NUMERIC(12,2) holds
// up to 9,999,999,999.99; this leaves headroom and rejects overflow/garbage input
// with a clean 400 instead of a NUMERIC-overflow 500.
const maxMoneyAmount = 1e9

// maxQuantity bounds a charge's quantity, which is stored as NUMERIC(10,2)
// (max ~99,999,999.99). A generous ceiling well under the column keeps a huge
// quantity from overflowing to a 500.
const maxQuantity = 1e6

var errSettlementRace = errors.New("settlement raced")

var errIdempotencyConflict = errors.New("idempotency key reused with a different payment")

// writeSettlementConflict reports a stale/concurrent claim without committing
// partial money state. Call only after the transaction has failed.
func writeSettlementConflict(w http.ResponseWriter, err error) bool {
	var conflict *settlementConflictError
	if errors.As(err, &conflict) {
		writeError(w, http.StatusConflict, conflict.msg)
		return true
	}
	if !errors.Is(err, errSettlementRace) {
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) {
			return false
		}
		chargeClaim := pgErr.Code == "23505" && pgErr.ConstraintName == "charge_claim_exclusive"
		retryTransaction := pgErr.Code == "40P01" || pgErr.Code == "40001"
		if !chargeClaim && !retryTransaction {
			return false
		}
	}
	writeError(w, http.StatusConflict,
		"Position wurde zwischenzeitlich bezahlt oder fakturiert – bitte neu laden.")
	return true
}

// isChargeClaimConflict reports the charge-claim trigger (069/070) refusing a
// charge that a payment and an invoice both want to own.
func isChargeClaimConflict(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "charge_claim_exclusive"
}

// isRetryableTxError reports a deadlock (40P01) or serialization failure (40001):
// Postgres rolled the whole transaction back, so nothing was written and the
// request may simply be repeated.
func isRetryableTxError(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "40P01" || pgErr.Code == "40001")
}

// retryTx runs write in a transaction, and again when PostgreSQL rolled it back for a
// deadlock or a serialization failure. write starts from nothing each time.
func (h *Handler) retryTx(ctx context.Context, write func(tx pgx.Tx) error) error {
	return h.retryTxAt(ctx, pgx.TxOptions{}, write)
}

// retryTxAt is retryTx with an isolation level of its own.
func (h *Handler) retryTxAt(ctx context.Context, opts pgx.TxOptions, write func(tx pgx.Tx) error) error {
	err := pgx.BeginTxFunc(ctx, h.Pool, opts, write)
	for try := 0; isRetryableTxError(err) && try < 2; try++ {
		err = pgx.BeginTxFunc(ctx, h.Pool, opts, write)
	}
	return err
}

// writeBusy answers 409 when others were in the way at every try (retryTx).
func writeBusy(w http.ResponseWriter, err error) bool {
	if !isRetryableTxError(err) {
		return false
	}
	writeError(w, http.StatusConflict, "Hier ändert gerade jemand anderes etwas. Bitte in einem Moment noch einmal versuchen.")
	return true
}

// lockVehiclesTx locks vehicles in id order, for a transaction that goes on to write them in
// an order of its own. Every writer of several vehicles takes them in this order (the plan's
// batches in applySpotBatchTx too): two of them wait for each other instead of deadlocking.
// NO KEY: a row that only refers to a vehicle can still be written meanwhile.
func lockVehiclesTx(ctx context.Context, tx pgx.Tx, ids []int64) error {
	_, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE`, ids)
	return err
}

// lockItemVehiclesTx does so for open items about to be settled, which come by date.
func lockItemVehiclesTx(ctx context.Context, tx pgx.Tx, items []owedItem) error {
	var ids []int64
	for _, it := range items {
		if it.Kind == "vehicle" {
			ids = append(ids, it.ID)
		}
	}
	return lockVehiclesTx(ctx, tx, ids)
}

// payment is one recorded money-in entry (see migration 023_payments.sql).
type payment struct {
	ID                int64     `json:"id"`
	PersonID          int64     `json:"person_id"`
	Amount            float64   `json:"amount"`
	PaidOn            time.Time `json:"paid_on"`
	Method            string    `json:"method"`
	Note              string    `json:"note"`
	VehicleID         *int64    `json:"vehicle_id"`
	CreatedAt         time.Time `json:"created_at"`
	Reversed          bool      `json:"reversed"` // storniert: kept for audit, excluded from all money sums
	ManagedSettlement bool      `json:"managed_settlement"`
	// Items are the resolved positions this payment settles (Gefährt/Pauschale/
	// Zusatzkosten + Zeitraum + Betrag), filled by ListPayments so the overview can
	// show what a payment covers — even across several Gefährte or Pauschalen.
	Items []attrItem `json:"items,omitempty"`
}

// paymentMethods is the closed set the UI offers; anything else is rejected so a
// typo can't create an unfilterable method.
var paymentMethods = map[string]bool{"bar": true, "ueberweisung": true, "paypal": true, "sonstiges": true}

const paymentColumns = `id, person_id, amount, paid_on, method, note, vehicle_id, created_at, reversed, (settles_kind IS NOT NULL)`

func scanPayment(row pgx.Row) (payment, error) {
	var p payment
	err := row.Scan(&p.ID, &p.PersonID, &p.Amount, &p.PaidOn, &p.Method, &p.Note, &p.VehicleID,
		&p.CreatedAt, &p.Reversed, &p.ManagedSettlement)
	return p, err
}

// ListPayments returns a person's recorded payments, newest first.
func (h *Handler) ListPayments(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// Paged with a generous default: unbounded loading was the exception among the
	// list endpoints (finding API-28); X-Total-Count lets a client see truncation.
	limit, offset := pageParams(r, 1000, 5000)
	h.totalCount(w, r.Context(), `SELECT count(*) FROM payments WHERE person_id=$1`, id)
	rows, err := h.Pool.Query(r.Context(),
		`SELECT `+paymentColumns+` FROM payments WHERE person_id=$1 ORDER BY paid_on DESC, id DESC LIMIT $2 OFFSET $3`, id, limit, offset)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	defer rows.Close()
	out := []payment{}
	for rows.Next() {
		p, serr := scanPayment(rows)
		if serr != nil {
			serverError(w, r, "query failed", serr)
			return
		}
		out = append(out, p)
	}
	if rerr := rows.Err(); rerr != nil {
		serverError(w, r, "query failed", rerr)
		return
	}
	// Attach the resolved positions (Gefährt/Pauschale/Zeitraum) each payment settles.
	pageIDs := make([]int64, 0, len(out))
	for _, p := range out {
		pageIDs = append(pageIDs, p.ID)
	}
	items, ierr := h.resolvePaymentItemsFor(r.Context(), id, pageIDs)
	if ierr != nil {
		serverError(w, r, "query failed", ierr)
		return
	}
	for i := range out {
		out[i].Items = items[out[i].ID]
	}
	writeJSON(w, http.StatusOK, out)
}

type allocRef struct {
	Kind string `json:"kind"` // "vehicle" | "charge"
	ID   int64  `json:"id"`
}

type paymentRequest struct {
	Amount float64 `json:"amount"`
	PaidOn string  `json:"paid_on"`
	Method string  `json:"method"`
	Note   string  `json:"note"`
	// Allocate (auto) marks open items paid oldest first up to Amount. Allocations
	// (explicit) settles exactly the chosen open items. Either way, each settled
	// item is linked to this payment (payment_allocations); the unallocated
	// remainder becomes the person's Guthaben.
	Allocate    bool       `json:"allocate"`
	Allocations []allocRef `json:"allocations"`
}

// owedItem is one open, individually-owed position (a standalone vehicle's rent
// or a standalone one-off charge). It carries both the settlement fields and the
// line fields an invoice needs.
type owedItem struct {
	Date       time.Time
	End        time.Time // last service day of a periodic line (zero for one-off lines: Date)
	Kind       string    // "vehicle" | "charge" | "agreement" | "recurring"
	ID         int64
	Period     string // sub-period key for periodic kinds; "" for discrete ones
	Label      string
	Quantity   float64
	UnitAmount float64
	LineTotal  float64
}

// lockKey is the identity of a fakturier-lockable position: kind + ref id +
// sub-period ("" for discrete vehicle/charge, "YYYY-MM"/"YYYY" for periodic).
func lockKey(kind string, refID int64, period string) string {
	return kind + ":" + strconv.FormatInt(refID, 10) + ":" + period
}

// periodPaidAuditState renders a per-period settlement change for the audit log —
// the state plus the fixed-partial amount (money received) when one was recorded,
// so a recorded Teilbetrag is reconstructable from the trail.
func periodPaidAuditState(paid bool, amount *float64) string {
	if !paid {
		return "offen"
	}
	if amount != nil {
		return fmt.Sprintf("Teilbetrag %.2f €", *amount)
	}
	return "bezahlt"
}

// periodKeySet turns a list of paid sub-period keys into a lookup set.
func periodKeySet(keys []string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		m[k] = true
	}
	return m
}

// businessDay returns t's calendar day in the business zone as a UTC-midnight
// date — the carrier form of DATE columns (see models.DayAfter).
func businessDay(t time.Time) time.Time {
	return models.DayAfter(t).AddDate(0, 0, -1)
}

// createdByFrom returns the acting user's id (for payments.created_by) or nil when
// the request has no authenticated actor (system paths). Kept here so the agreement
// and recurring handlers can stamp their period auto-payments without importing auth.
func createdByFrom(ctx context.Context) *int64 {
	if u, ok := auth.UserFrom(ctx); ok {
		return &u.ID
	}
	return nil
}

// periodPaymentNote labels a per-period settlement auto-payment for the payments
// list / audit trail, e.g. "Pauschale 2026-05 (Slider)".
func periodPaymentNote(kind, period string) string {
	label := "Periode"
	switch kind {
	case "agreement":
		label = "Pauschale"
	case "recurring":
		label = "Nebenkosten"
	}
	return label + " " + period + " (Slider)"
}

// recordPeriodPaymentTx books the real Zahlungseingang that settles
// ONE Pauschale/Nebenkosten sub-period. Per-period settlements historically only
// flipped an off-book flag; this makes the received money a first-class payment so
// it shows in the payments list and audit like every other. The row is auto=true
// and linked to (settles_kind, settles_ref, settles_period). Repeating the same
// active receipt is idempotent; replacing or resetting existing history is
// blocked until a dedicated reversal/rebooking workflow is available. A zero
// amount records no row — the settled flag alone marks a 0-cost period paid.
func recordPeriodPaymentTx(ctx context.Context, tx pgx.Tx, now time.Time, personID int64, kind string, refID int64, period string, amount float64, createdBy *int64) error {
	// A repeated click is not a new receipt; keep its ID, actual date and metadata.
	var existing float64
	err := tx.QueryRow(ctx, `SELECT amount FROM payments WHERE auto AND NOT reversed AND settles_kind=$1 AND settles_ref=$2 AND settles_period=$3 FOR UPDATE`, kind, refID, period).Scan(&existing)
	if err == nil && round2(existing) == round2(amount) {
		return nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err := preservePeriodPaymentHistoryTx(ctx, tx, now, kind, refID, period); err != nil {
		return err
	}
	if err := protectCurrentReceiptTx(ctx, tx, kind, period); err != nil {
		return err
	}
	if amount < 0.005 {
		return nil
	}
	_, err = tx.Exec(ctx,
		`INSERT INTO payments (person_id, amount, method, note, auto, settles_kind, settles_ref, settles_period, created_by)
		 VALUES ($1,$2,'bar',$3,true,$4,$5,$6,$7)`,
		personID, amount, periodPaymentNote(kind, period), kind, refID, period, createdBy)
	return err
}

// deletePeriodPaymentTx only permits a flag-only reset when no real payment
// history exists and the flag does not stand for a payment that is due or missing
// in a closed tax year. To be asked before the flag is reset. It deliberately never
// deletes an accounting receipt.
func deletePeriodPaymentTx(ctx context.Context, tx pgx.Tx, now time.Time, kind string, refID int64, period string) error {
	return preservePeriodPaymentHistoryTx(ctx, tx, now, kind, refID, period)
}

// openOwedItems enumerates a person's open individually-owed positions, oldest
// first: uncovered active vehicles (rent) and standalone unpaid one-off charges.
// Pauschale-covered vehicles and per-period Pauschale/recurring costs are left to
// their own settlement.
func (h *Handler) openOwedItems(r *http.Request, personID int64) ([]owedItem, error) {
	return h.openOwedItemsFrom(r, h.Pool, personID)
}

// openOwedItemsFrom is openOwedItems reading through q, so a transaction can use it.
func (h *Handler) openOwedItemsFrom(r *http.Request, q dbQuerier, personID int64) ([]owedItem, error) {
	ctx := r.Context()
	now := h.now()

	ags, err := h.loadAgreementsFrom(ctx, q, personID, now)
	if err != nil {
		return nil, err
	}

	var items []owedItem
	vehicles, _, err := h.loadVehiclesWithCategoriesFrom(r, q, personID)
	if err != nil {
		return nil, err
	}
	for i := range vehicles {
		v := &vehicles[i]
		// coveringAgreements honors person-wide agreements (empty VehicleIDs = all)
		// and the start-date guard — a raw VehicleIDs scan would miss both and list
		// covered rent as individually owed.
		if v.Paid || v.Archived || v.AccruedCost <= 0.005 || len(coveringAgreements(ags, v.ID, v.StartDate)) > 0 {
			continue
		}
		label := strings.TrimSpace(v.Label)
		if label == "" {
			label = strings.TrimSpace(v.LicensePlate)
		}
		if label == "" {
			label = v.CategoryName
		}
		items = append(items, owedItem{
			Date: v.StartDate, Kind: "vehicle", ID: v.ID,
			Label:    "Einstellplatz: " + label + " (ab " + v.StartDate.Format("02.01.2006") + ")",
			Quantity: 1, UnitAmount: v.AccruedCost, LineTotal: v.AccruedCost,
		})
	}

	// A charge a payment allocation already claims is settled by that money, even
	// if its flag reads open (legacy toggle-off state, BIL-03) — it is neither open
	// for another settlement nor for an invoice.
	rows, err := q.Query(ctx,
		`SELECT c.id, c.description, c.quantity, c.amount, c.charged_on FROM charges c
		   WHERE c.person_id=$1 AND c.vehicle_id IS NULL AND NOT c.paid
		     AND NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.kind='charge' AND pa.ref_id=c.id)`, personID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var it owedItem
		var desc string
		var qty, unit float64
		if err := rows.Scan(&it.ID, &desc, &qty, &unit, &it.Date); err != nil {
			return nil, err
		}
		if qty <= 0 {
			qty = 1
		}
		it.Kind, it.Label, it.Quantity, it.UnitAmount, it.LineTotal = "charge", desc, qty, unit, round2(unit*qty)
		if it.LineTotal > 0.005 {
			items = append(items, it)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// A position already billed by an active invoice is settled via that invoice —
	// exclude it here so it can't be paid a second time (slider / allocation).
	locked, err := h.lockedPositionsFrom(ctx, q, personID)
	if err != nil {
		return nil, err
	}
	// Drop any position an active invoice already billed so it can't be settled a
	// second time via the slider / an allocation. A position is locked at the
	// (kind, ref) level regardless of period: a wholesale charge or ANY invoiced
	// vehicle period takes the item off the manual money path — settle via the
	// invoice instead.
	if len(locked) > 0 {
		lockedRef := map[string]bool{}
		for k := range locked {
			if idx := strings.LastIndex(k, ":"); idx >= 0 {
				lockedRef[k[:idx]] = true
			}
		}
		kept := items[:0]
		for _, it := range items {
			if lockedRef[it.Kind+":"+strconv.FormatInt(it.ID, 10)] {
				continue
			}
			kept = append(kept, it)
		}
		items = kept
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Date.Before(items[j].Date) })
	return items, nil
}

// dueItems drops the charges dated ahead. They do not count towards the balance yet
// (chargeDueSQL), so credit and the automatic allocation leave them; paying one ahead is a choice.
func (h *Handler) dueItems(items []owedItem) []owedItem {
	until := models.DayAfter(h.now())
	return slices.DeleteFunc(slices.Clone(items), func(it owedItem) bool {
		return it.Kind == "charge" && !it.Date.Before(until)
	})
}

// boundCharge is one open Zusatzkosten charge bound to a vehicle: a vehicle's
// slider also settles the charges bound to it (they follow the Gefährt via
// chargeSettled), so their open amount folds into the same auto-payment — the
// money matches the "bezahlt · Gefährt" display and the balance nets to 0
// (otherwise the bound charge stays owed while showing paid).
type boundCharge struct {
	id    int64
	total float64
}

// toggleOwedFrom computes what a paid-toggle's auto-payment must cover: the item's
// own open amount plus (vehicle only) its bound open charges. Only standalone,
// still-open items are in openOwedItemsFrom; that's their owed amount. Paid-toggle
// callers pass their transaction after acquiring the person and item row locks.
func (h *Handler) toggleOwedFrom(r *http.Request, q dbQuerier, kind string, refID, personID int64) (float64, []boundCharge, error) {
	ctx := r.Context()
	items, err := h.openOwedItemsFrom(r, q, personID)
	if err != nil {
		return 0, nil, err
	}
	var amt float64
	for _, it := range items {
		if it.Kind == kind && it.ID == refID {
			amt = it.LineTotal
		}
	}
	var bound []boundCharge
	if kind == "vehicle" {
		// A bound charge an active invoice bills is settled through that invoice
		// (paying it never flips charges.paid). Counting it here made the claim
		// trigger refuse the whole toggle — a permanent 409 on the vehicle slider
		// (BIL-04). Same filter as settleAgreementExtrasTx.
		rows, qerr := q.Query(ctx,
			`SELECT c.id, c.amount, c.quantity FROM charges c
			  WHERE c.vehicle_id=$1 AND NOT c.paid
			    AND NOT EXISTS (SELECT 1 FROM invoice_source s JOIN invoices i ON i.id=s.invoice_id
			                     WHERE s.kind='charge' AND s.ref_id=c.id AND NOT i.canceled)`, refID)
		if qerr != nil {
			return 0, nil, qerr
		}
		for rows.Next() {
			var id int64
			var a, q float64
			if err := rows.Scan(&id, &a, &q); err != nil {
				rows.Close()
				return 0, nil, err
			}
			if q <= 0 {
				q = 1
			}
			if t := round2(a * q); t > 0.005 {
				bound = append(bound, boundCharge{id, t})
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, nil, err
		}
	}
	return amt, bound, nil
}

// syncTogglePaymentTx keeps a per-item "auto" payment in step with its paid
// toggle, so flipping the one-tap slider actually moves money (P2.3): setting an
// item paid records a payment for its open amount linked to it; setting it open
// reverses that auto-payment while retaining its receipt and audit history.
// Manual payments (auto=false) are never touched.
// Idempotent.
//
// Runs inside the caller's transaction together with the item's paid-flag
// UPDATE, so a failure can never leave a phantom payment/credit: both commit or
// neither does. amt/bound are refreshed inside the caller's transaction after
// the shared person lock, while the item is still open.
func (h *Handler) syncTogglePaymentTx(ctx context.Context, tx pgx.Tx, kind string, refID, personID int64, paid bool, amt float64, bound []boundCharge) error {
	if !paid {
		rows, err := tx.Query(ctx, `SELECT p.id FROM payments p
			WHERE p.auto AND NOT p.reversed AND EXISTS (
			SELECT 1 FROM payment_allocations a WHERE a.payment_id=p.id AND a.kind=$1 AND a.ref_id=$2)
			ORDER BY p.id FOR UPDATE`, kind, refID)
		if err != nil {
			return err
		}
		ids := []int64{}
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if err := protectPaymentChangesTx(ctx, tx, ids); err != nil {
			return err
		}
		// A vehicle's auto-payment also settled the charges bound to it — reopen
		// them (their paid flag was set by this payment) before removing it.
		if kind == "vehicle" {
			if _, err := tx.Exec(ctx,
				`UPDATE charges SET paid=false WHERE vehicle_id=$1 AND id IN (
				   SELECT ca.ref_id FROM payment_allocations ca
				    WHERE ca.kind='charge' AND ca.payment_id IN (
				      SELECT payment_id FROM payment_allocations WHERE kind='vehicle' AND ref_id=$1))`, refID); err != nil {
				return err
			}
		}
		for _, paymentID := range ids {
			if err := reverseTogglePaymentTx(ctx, tx, paymentID); err != nil {
				return err
			}
		}
		return nil
	}
	var boundTotal float64
	for _, b := range bound {
		boundTotal += b.total
	}
	if amt+boundTotal < 0.005 {
		return nil // nothing open to pay (already covered / zero) — just the flag flips
	}
	var createdBy *int64
	if u, ok := auth.UserFrom(ctx); ok {
		createdBy = &u.ID
	}
	// Serialize concurrent toggles of the SAME item: a transaction-scoped
	// advisory lock makes the exists-check below reliable, so racing toggles
	// (double-tap, retry, two tabs) mint exactly one auto-payment, not N.
	//
	// Der Schlüssel kommt über advisoryKey, nicht über `hashtext($1)::bigint`:
	// hashtext liefert einen vorzeichenbehafteten int4 und schnitte den Schlüsselraum
	// von 2^64 auf 2^32 zusammen. Alle Sperren dieser Datenbank teilen sich EINEN
	// Namensraum, also könnte eine solche Kollision auch eine ganz andere Sperre
	// treffen — ein grundloses Blockieren, das niemand erklären kann.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`,
		advisoryKey("parkrr.payment."+kind+":"+strconv.FormatInt(refID, 10))); err != nil {
		return err
	}
	// Any allocation (auto OR manual) already settles this item — don't mint a
	// second one. Checking only p.auto would let a manually-settled item that was
	// toggled open and paid again hit the (kind,ref_id) unique index → 500.
	var exists bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM payment_allocations WHERE kind=$1 AND ref_id=$2)`,
		kind, refID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil // already covered (won the race elsewhere)
	}
	if err := protectCurrentReceiptTx(ctx, tx, "", ""); err != nil {
		return err
	}
	// Payments are IMMUTABLE (BAO §131 — a DB trigger blocks changing amount), so the
	// amount must be right at INSERT time. Decide which bound charges are still
	// claimable BEFORE minting the payment: a charge already allocated elsewhere stays
	// with its winner and is not counted, so the payment never carries credit for money
	// that settled another position (finding H-03, phantom credit).
	claimable := make([]boundCharge, 0, len(bound))
	claimed := amt
	for _, b := range bound {
		var taken bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM payment_allocations WHERE kind='charge' AND ref_id=$1)`, b.id).Scan(&taken); err != nil {
			return err
		}
		if taken {
			continue
		}
		claimable = append(claimable, b)
		claimed += b.total
	}
	var pid int64
	if err := tx.QueryRow(ctx,
		`INSERT INTO payments (person_id, amount, method, note, auto, created_by)
		 VALUES ($1,$2,'bar','Slider „bezahlt"',true,$3) RETURNING id`, personID, round2(claimed), createdBy).Scan(&pid); err != nil {
		return err
	}
	// The primary allocation is this payment's claim. ON CONFLICT guards the
	// toggle-vs-manual-payment race the per-item advisory lock does not cover. If the
	// primary — or a charge we pre-counted — was claimed in the tiny window since the
	// checks above, the immutable payment can't be trimmed: roll the whole toggle back
	// so nothing settles at the wrong amount. A retry then re-plans against the new
	// state and is a clean no-op / correct partial (finding H-03).
	pTag, err := tx.Exec(ctx,
		`INSERT INTO payment_allocations (payment_id, kind, ref_id, amount) VALUES ($1,$2,$3,$4)
		 ON CONFLICT (kind, ref_id) DO NOTHING`, pid, kind, refID, amt)
	if err != nil {
		return err
	}
	if pTag.RowsAffected() == 0 {
		return fmt.Errorf("%w on %s %d; retry", errSettlementRace, kind, refID)
	}
	for _, b := range claimable {
		cTag, cerr := tx.Exec(ctx,
			`INSERT INTO payment_allocations (payment_id, kind, ref_id, amount) VALUES ($1,'charge',$2,$3)
			 ON CONFLICT (kind, ref_id) DO NOTHING`, pid, b.id, b.total)
		if cerr != nil {
			return cerr
		}
		if cTag.RowsAffected() == 0 {
			return fmt.Errorf("%w on charge %d; retry", errSettlementRace, b.id)
		}
		if _, err := tx.Exec(ctx, `UPDATE charges SET paid=true WHERE id=$1`, b.id); err != nil {
			return err
		}
	}
	return nil
}

// reverseTogglePaymentTx corrects a mistaken paid marker, not a real refund.
// Receipt ID, date and tax metadata survive; released claims are kept in audit.
func reverseTogglePaymentTx(ctx context.Context, tx pgx.Tx, id int64) error {
	var claims json.RawMessage
	if err := tx.QueryRow(ctx, `SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]'::jsonb)
		FROM payment_allocations a WHERE a.payment_id=$1`, id).Scan(&claims); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE payments SET reversed=true,reversed_at=now(),reversed_by=$2
		WHERE id=$1 AND auto AND NOT reversed`, id, createdByFrom(ctx)); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM payment_allocations WHERE payment_id=$1`, id); err != nil {
		return err
	}
	var actorID int64
	actorName := "system"
	if actor, ok := auth.UserFrom(ctx); ok {
		actorID, actorName = actor.ID, actor.Username
	}
	return auditExec(ctx, tx, actorID, actorName, "update", "payment", id,
		"Bezahlt-Markierung korrigiert; Originalzahlung erhalten. Keine tatsächliche Rückzahlung.",
		map[string]any{"reversed": map[string]any{"old": false, "new": true}, "released_allocations": claims})
}

// settleItemTx settles ONE open position inside a transaction, atomically and
// idempotently: it CLAIMS the position via a payment_allocations row (unique on
// (kind, ref_id)) first, and only flips the paid toggle if the claim won. A lost
// race — the position was already allocated by another payment — is a clean no-op,
// never an orphaned paid flag with no allocation. Returns whether it settled and,
// for a settled vehicle, its id so the caller can auto-archive after commit.
//
// A vehicle's allocation pays its rent accrued through today (it.LineTotal is the
// accrual as of today), so paid_through records exactly that day: rent after it is
// owed and invoiced again (BIL-02). The caller holds the person's invoice lock;
// a vehicle an invoice claimed since the open items were read is skipped here
// (only charges have a DB-level claim guard, BIL-05).
func settleItemTx(ctx context.Context, tx pgx.Tx, paymentID int64, it owedItem, today time.Time) (settled bool, archiveVehicle int64, err error) {
	if it.Kind == "vehicle" {
		if inv, ierr := periodInvoicedTx(ctx, tx, "vehicle", it.ID, ""); ierr != nil {
			return false, 0, ierr
		} else if inv {
			return false, 0, nil // billed meanwhile — settle via the invoice
		}
	}
	ct, err := tx.Exec(ctx,
		`INSERT INTO payment_allocations (payment_id, kind, ref_id, amount)
		 VALUES ($1,$2,$3,$4) ON CONFLICT (kind, ref_id) DO NOTHING`,
		paymentID, it.Kind, it.ID, it.LineTotal)
	if err != nil {
		return false, 0, err
	}
	if ct.RowsAffected() == 0 {
		return false, 0, nil // already settled by another payment — skip, no orphan
	}
	switch it.Kind {
	case "vehicle":
		if _, err := tx.Exec(ctx,
			`UPDATE vehicles SET paid=true, paid_through=$2, updated_at=now() WHERE id=$1`, it.ID, today); err != nil {
			return false, 0, err
		}
		return true, it.ID, nil
	case "charge":
		if _, err := tx.Exec(ctx, `UPDATE charges SET paid=true WHERE id=$1 AND vehicle_id IS NULL`, it.ID); err != nil {
			return false, 0, err
		}
	}
	return true, 0, nil
}

// settlePaymentTx applies a freshly-recorded payment to the person's open items —
// explicit selection (req.Allocations) or auto oldest-first (req.Allocate), whole
// items only — inside the caller's transaction. `items` must be read BEFORE the tx
// (openOwedItems uses the pool; reading it here would grab a second connection
// while holding the tx's, deadlocking the pool under concurrency). The unallocated
// remainder stays as the payment's Guthaben. Returns the count settled and the
// vehicle ids to auto-archive after the tx commits.
func (h *Handler) settlePaymentTx(ctx context.Context, tx pgx.Tx, paymentID int64, req *paymentRequest, items []owedItem) (int, []int64, error) {
	var targets []owedItem
	strict := false
	if len(req.Allocations) > 0 {
		want := map[string]bool{}
		for _, a := range req.Allocations {
			want[a.Kind+":"+strconv.FormatInt(a.ID, 10)] = true
		}
		for _, it := range items {
			if want[it.Kind+":"+strconv.FormatInt(it.ID, 10)] {
				targets = append(targets, it)
			}
		}
	} else if req.Allocate {
		targets = h.dueItems(items)
		strict = true // auto: stop at the first item the amount can't cover
	}

	if err := lockItemVehiclesTx(ctx, tx, targets); err != nil {
		return 0, nil, err
	}

	remaining := req.Amount
	settled := 0
	var archive []int64
	for _, it := range targets {
		if remaining+0.005 < it.LineTotal {
			if strict {
				break
			}
			continue // explicit: skip an unaffordable pick, still settle the rest
		}
		ok, veh, serr := settleItemTx(ctx, tx, paymentID, it, businessDay(h.now()))
		if serr != nil {
			return settled, archive, serr
		}
		if !ok {
			continue // lost the race for this item; leave the amount for the rest
		}
		if veh > 0 {
			archive = append(archive, veh)
		}
		remaining -= it.LineTotal
		settled++
	}
	return settled, archive, nil
}

// validatePayment normalizes and checks a payment request, returning the parsed
// date. A non-empty badMsg is a 400 reason; a non-nil error is a 500. A bound
// vehicle (optional context) must belong to the same person.
// validatePayment normalizes and validates a payment request, returning the
// effective paid_on date and a non-empty message when the input is invalid.
func (h *Handler) validatePayment(req *paymentRequest) (time.Time, string) {
	req.Method = trim(req.Method)
	req.Note = trim(req.Note)
	if req.Method == "" {
		req.Method = "bar"
	}
	if !paymentMethods[req.Method] {
		return time.Time{}, "unknown payment method"
	}
	if req.Amount <= 0 {
		return time.Time{}, "amount must be greater than 0"
	}
	// Reject out-of-range amounts before they hit NUMERIC(12,2) and 500 with an
	// overflow error. maxMoneyAmount fits the column with headroom.
	if req.Amount > maxMoneyAmount {
		return time.Time{}, "amount exceeds the allowed maximum"
	}
	if !validNoteLength(req.Note) {
		return time.Time{}, "note is too long"
	}
	paidOn := h.now()
	if trim(req.PaidOn) != "" {
		if !validDateLength(trim(req.PaidOn)) {
			return time.Time{}, "paid_on is too long"
		}
		t, perr := time.Parse(dateLayout, trim(req.PaidOn))
		if perr != nil {
			return time.Time{}, "paid_on must be YYYY-MM-DD"
		}
		paidOn = t
	}
	return paidOn, ""
}

func validIdempotencyKey(key string) bool {
	if len(key) < 8 || len(key) > 128 || strings.TrimSpace(key) != key {
		return false
	}
	for i := 0; i < len(key); i++ {
		if key[i] < 0x21 || key[i] > 0x7e {
			return false
		}
	}
	return true
}

// createIdempotency is the optional Idempotency-Key of a create endpoint, scoped
// to the acting user like payment keys. An empty key means the header was absent:
// behave as before.
type createIdempotency struct {
	key, fingerprint string
	actor            *int64
}

// Lookups for idempotentRowID (constant SQL; the row's id is the response).
const (
	chargeIdempotencyLookup = `SELECT id, request_fingerprint FROM charges
	  WHERE idempotency_actor IS NOT DISTINCT FROM $1 AND idempotency_key=$2`
	recurringIdempotencyLookup = `SELECT id, request_fingerprint FROM recurring_charges
	  WHERE idempotency_actor IS NOT DISTINCT FROM $1 AND idempotency_key=$2`
)

// idempotencyFor reads and validates the optional Idempotency-Key header and
// fingerprints the normalized request. ok=false means the error response was
// already written.
func idempotencyFor(w http.ResponseWriter, r *http.Request, payload any) (createIdempotency, bool) {
	out := createIdempotency{key: r.Header.Get("Idempotency-Key")}
	if out.key == "" {
		return out, true
	}
	if !validIdempotencyKey(out.key) {
		writeError(w, http.StatusBadRequest, "invalid Idempotency-Key header")
		return out, false
	}
	fp, err := requestFingerprint(payload)
	if err != nil {
		serverError(w, r, "could not validate request", err)
		return out, false
	}
	out.fingerprint, out.actor = fp, createdByFrom(r.Context())
	return out, true
}

// idempotentRowID finds the row an earlier request created under this actor +
// key. A different fingerprint is errIdempotencyConflict (409), never a replay.
func idempotentRowID(ctx context.Context, q rowQuerier, lookup string, idem createIdempotency) (int64, bool, error) {
	var id int64
	var stored string
	err := q.QueryRow(ctx, lookup, idem.actor, idem.key).Scan(&id, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	if stored != idem.fingerprint {
		return 0, true, errIdempotencyConflict
	}
	return id, true, nil
}

// writeIdempotencyError answers a failed Idempotency-Key check: 409 for a key
// reused with a different request, 500 otherwise.
func writeIdempotencyError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errIdempotencyConflict) {
		writeError(w, http.StatusConflict, "Idempotency-Key was already used for another request")
		return
	}
	if err == nil {
		err = errors.New("the first request's row is gone")
	}
	serverError(w, r, "could not check request", err)
}

// writeIdempotentReplay answers a retried create with the first result.
func writeIdempotentReplay(w http.ResponseWriter, id int64) {
	w.Header().Set("Idempotent-Replayed", "true")
	writeJSON(w, http.StatusCreated, map[string]int64{"id": id})
}

// paymentFingerprint hashes the normalized payment request, so a replayed
// Idempotency-Key can be told apart from a key reused for a different payment.
func paymentFingerprint(personID int64, req paymentRequest, paidOn time.Time) (string, error) {
	allocations := append([]allocRef(nil), req.Allocations...)
	sort.Slice(allocations, func(i, j int) bool {
		if allocations[i].Kind == allocations[j].Kind {
			return allocations[i].ID < allocations[j].ID
		}
		return allocations[i].Kind < allocations[j].Kind
	})
	payload := struct {
		PersonID    int64      `json:"person_id"`
		Amount      float64    `json:"amount"`
		PaidOn      string     `json:"paid_on"`
		Method      string     `json:"method"`
		Note        string     `json:"note"`
		Allocate    bool       `json:"allocate"`
		Allocations []allocRef `json:"allocations"`
	}{personID, req.Amount, paidOn.Format(dateLayout), req.Method, req.Note, req.Allocate, allocations}
	return requestFingerprint(payload)
}

// requestFingerprint hashes a normalized request payload for the Idempotency-Key
// check: the same key with a different fingerprint is a 409, never a replay.
func requestFingerprint(payload any) (string, error) {
	b, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

// idempotentPayment finds a prior result for the authenticated actor and key.
// A replay returns the original response without re-running settlement side
// effects; a mismatched fingerprint is a caller error, never a second payment.
func idempotentPayment(ctx context.Context, q rowQuerier, createdBy *int64, key, fingerprint string) (payment, int, bool, error) {
	var paymentID int64
	var stored string
	err := q.QueryRow(ctx,
		`SELECT id, request_fingerprint FROM payments
		  WHERE created_by IS NOT DISTINCT FROM $1 AND idempotency_key=$2`, createdBy, key).
		Scan(&paymentID, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return payment{}, 0, false, nil
	}
	if err != nil {
		return payment{}, 0, false, err
	}
	if stored != fingerprint {
		return payment{}, 0, true, errIdempotencyConflict
	}
	p, err := scanPayment(q.QueryRow(ctx, `SELECT `+paymentColumns+` FROM payments WHERE id=$1`, paymentID))
	if err != nil {
		return payment{}, 0, true, err
	}
	var settled int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM payment_allocations WHERE payment_id=$1`, paymentID).Scan(&settled); err != nil {
		return payment{}, 0, true, err
	}
	return p, settled, true, nil
}

func writePaymentResult(w http.ResponseWriter, p payment, settled int, replayed bool) {
	if replayed {
		w.Header().Set("Idempotent-Replayed", "true")
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id": p.ID, "person_id": p.PersonID, "amount": p.Amount, "paid_on": p.PaidOn,
		"method": p.Method, "note": p.Note, "vehicle_id": p.VehicleID, "created_at": p.CreatedAt,
		"settled": settled,
	})
}

// CreatePayment records a payment for a person (editor role).
func (h *Handler) CreatePayment(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req paymentRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	paidOn, badMsg := h.validatePayment(&req)
	if badMsg != "" {
		writeError(w, http.StatusBadRequest, badMsg)
		return
	}
	var createdBy *int64
	if u, ok := auth.UserFrom(r.Context()); ok {
		createdBy = &u.ID
	}
	key := r.Header.Get("Idempotency-Key")
	if key != "" && !validIdempotencyKey(key) {
		writeError(w, http.StatusBadRequest, "invalid Idempotency-Key header")
		return
	}
	var fingerprint string
	if key != "" {
		var err error
		fingerprint, err = paymentFingerprint(id, req, paidOn)
		if err != nil {
			serverError(w, r, "could not validate payment request", err)
			return
		}
	}
	ctx := r.Context()
	if key != "" {
		prior, priorSettled, found, err := idempotentPayment(ctx, h.Pool, createdBy, key, fingerprint)
		if errors.Is(err, errIdempotencyConflict) {
			writeError(w, http.StatusConflict, "Idempotency-Key was already used for another payment")
			return
		}
		if err != nil {
			serverError(w, r, "could not check payment request", err)
			return
		}
		if found {
			writePaymentResult(w, prior, priorSettled, true)
			return
		}
	}
	var openItems []owedItem
	// Record the payment and settle its items in ONE transaction so a settlement
	// failure can never leave a half-allocated payment or a paid-but-unallocated
	// orphan (the whole thing commits or rolls back together).
	var p payment
	var settled int
	var archive []int64
	var replayed bool
	txErr := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		if err := lockInvoicePersonTx(ctx, tx, id); err != nil {
			return err
		}
		if req.Allocate || len(req.Allocations) > 0 {
			var err error
			openItems, err = h.openOwedItemsFrom(r, tx, id)
			if err != nil {
				return err
			}
		}
		if key != "" {
			prior, priorSettled, found, err := idempotentPayment(ctx, tx, createdBy, key, fingerprint)
			if err != nil {
				return err
			}
			if found {
				p, settled, replayed = prior, priorSettled, true
				return nil
			}
		}
		if err := protectPaymentChangesTx(ctx, tx, nil, paidOn); err != nil {
			return err
		}

		var pp payment
		var err error
		if key == "" {
			// Backward compatibility for existing API clients: the official frontend
			// sends a key, while legacy callers retain the pre-hardening insert path.
			pp, err = scanPayment(tx.QueryRow(ctx,
				`INSERT INTO payments (person_id, amount, paid_on, method, note, created_by)
				 VALUES ($1,$2,$3,$4,$5,$6) RETURNING `+paymentColumns,
				id, req.Amount, paidOn, req.Method, req.Note, createdBy))
		} else {
			pp, err = scanPayment(tx.QueryRow(ctx,
				`INSERT INTO payments (person_id, amount, paid_on, method, note, created_by, idempotency_key, request_fingerprint)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
				 ON CONFLICT (COALESCE(created_by, 0), idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
				 RETURNING `+paymentColumns,
				id, req.Amount, paidOn, req.Method, req.Note, createdBy, key, fingerprint))
			if errors.Is(err, pgx.ErrNoRows) {
				prior, priorSettled, found, lookupErr := idempotentPayment(ctx, tx, createdBy, key, fingerprint)
				if lookupErr != nil {
					return lookupErr
				}
				if !found {
					return errors.New("idempotency conflict winner not visible")
				}
				p, settled, replayed = prior, priorSettled, true
				return nil
			}
		}
		if err != nil {
			return err
		}
		p = pp
		if len(openItems) > 0 {
			// CreateInvoice's per-person lock: no invoice can claim these items
			// between the open-items read and the claims below (BIL-05).
			if err := lockInvoicePersonTx(ctx, tx, id); err != nil {
				return err
			}
			n, arch, serr := h.settlePaymentTx(ctx, tx, p.ID, &req, openItems)
			if serr != nil {
				return serr
			}
			settled, archive = n, arch
		}
		// Trail commits with the payment (atomic).
		if err := h.auditChangeTx(ctx, tx, r, "create", "payment", p.ID,
			fmt.Sprintf("recorded payment %.2f € (%s)", p.Amount, p.Method),
			map[string]any{
				"amount":    map[string]any{"old": nil, "new": p.Amount},
				"method":    map[string]any{"old": nil, "new": p.Method},
				"person_id": map[string]any{"old": nil, "new": p.PersonID},
			}); err != nil {
			return err
		}
		if settled > 0 {
			if err := h.auditChangeTx(ctx, tx, r, "update", "payment", p.ID,
				fmt.Sprintf("stamped %d position(s) as paid", settled),
				auditSnapshot(map[string]any{"settled_positions": settled})); err != nil {
				return err
			}
		}
		return nil
	})
	if writeSettlementConflict(w, txErr) {
		return
	}
	if txErr != nil {
		if errors.Is(txErr, errIdempotencyConflict) {
			writeError(w, http.StatusConflict, "Idempotency-Key was already used for another payment")
			return
		}
		if isForeignKeyViolation(txErr) {
			writeError(w, http.StatusBadRequest, "person does not exist")
			return
		}
		serverError(w, r, "could not record payment", txErr)
		return
	}
	// Archive now-closed vehicles after the money is durably committed.
	for _, vid := range archive {
		h.autoArchiveIfClosed(r, vid)
	}
	writePaymentResult(w, p, settled, replayed)
}

// DeletePayment removes a recorded payment (editor role) and reverts the items
// it stamped: for each of its allocations, if no OTHER payment still covers that
// item, its paid toggle is cleared. Manually-toggled items (no allocation) are
// never touched. The allocations themselves cascade with the payment.
func (h *Handler) DeletePayment(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	ctx := r.Context()
	type ref struct {
		kind string
		id   int64
	}
	type invPay struct {
		invoiceID int64
		amount    float64
	}
	var reversedBy *int64
	if u, ok := auth.UserFrom(ctx); ok {
		reversedBy = &u.ID
	}
	deleted := false
	var delAmt float64
	var delMethod string
	var delOn time.Time
	txErr := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		var personID int64
		if err := tx.QueryRow(ctx, `SELECT person_id FROM payments WHERE id=$1`, id).Scan(&personID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errPaymentNotFound
			}
			return err
		}
		if _, err := lockPaymentBankTransactionsTx(ctx, tx, id); err != nil {
			return err
		}
		if err := lockInvoicePersonTx(ctx, tx, personID); err != nil {
			return err
		}
		// A legacy orphan payment can acquire a bank link while we wait for the
		// person lock. Recheck with nonblocking bank locks before reversing it.
		bankIDs, err := lockPaymentBankTransactionsTx(ctx, tx, id)
		if err != nil {
			return err
		}
		var settlesKind *string
		if err := tx.QueryRow(ctx,
			`SELECT settles_kind FROM payments WHERE id=$1 AND NOT reversed FOR UPDATE`, id).
			Scan(&settlesKind); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errPaymentNotFound
			}
			return err
		}
		if settlesKind != nil {
			return errPeriodManagedPayment
		}
		if err := protectPaymentChangesTx(ctx, tx, []int64{id}); err != nil {
			return err
		}
		// Position toggles this payment stamped, and invoice allocations it funded.
		var refs []ref
		prows, err := tx.Query(ctx, `SELECT kind, ref_id FROM payment_allocations WHERE payment_id=$1`, id)
		if err != nil {
			return err
		}
		for prows.Next() {
			var rf ref
			if err := prows.Scan(&rf.kind, &rf.id); err != nil {
				prows.Close()
				return err
			}
			refs = append(refs, rf)
		}
		prows.Close()
		if err := prows.Err(); err != nil {
			return err
		}
		// Lock the invoices this payment funded BEFORE touching their
		// invoice_payments rows — the order CancelInvoice uses (invoice row, then its
		// invoice_payments). Deleting the links first and updating the invoice last
		// took the two locks in the opposite order and deadlocked a concurrent Storno
		// (BIL-07). Ordered by id so two reversals never cross either.
		if _, err := tx.Exec(ctx,
			`SELECT id FROM invoices WHERE id IN (SELECT invoice_id FROM invoice_payments WHERE payment_id=$1)
			  ORDER BY id FOR UPDATE`, id); err != nil {
			return err
		}
		var invPays []invPay
		irows, err := tx.Query(ctx, `SELECT invoice_id, amount FROM invoice_payments WHERE payment_id=$1`, id)
		if err != nil {
			return err
		}
		for irows.Next() {
			var ip invPay
			if err := irows.Scan(&ip.invoiceID, &ip.amount); err != nil {
				irows.Close()
				return err
			}
			invPays = append(invPays, ip)
		}
		irows.Close()
		if err := irows.Err(); err != nil {
			return err
		}
		var invoiceIDs []int64
		for _, ip := range invPays {
			invoiceIDs = append(invoiceIDs, ip.invoiceID)
		}
		vehicleIDs, err := invoiceVehicleIDsTx(ctx, tx, invoiceIDs)
		if err != nil {
			return err
		}
		for _, rf := range refs {
			if rf.kind == "vehicle" {
				vehicleIDs = append(vehicleIDs, rf.id)
			}
		}
		if err := lockVehiclesTx(ctx, tx, vehicleIDs); err != nil {
			return err
		}

		// BAO §131: don't hard-delete a booked money-in — reverse it (Storno). The
		// row is KEPT and flagged reversed (excluded from every money sum, retained
		// for audit); its allocations and invoice links are removed so the settlement
		// is undone. Re-reversing (already reversed) affects no row → not found.
		var releasedAllocations, releasedInvoicePayments json.RawMessage
		if err := tx.QueryRow(ctx, `SELECT
			(SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]'::jsonb)
			 FROM payment_allocations a WHERE a.payment_id=$1),
			(SELECT COALESCE(jsonb_agg(to_jsonb(ip) ORDER BY ip.id),'[]'::jsonb)
			 FROM invoice_payments ip WHERE ip.payment_id=$1)`, id).
			Scan(&releasedAllocations, &releasedInvoicePayments); err != nil {
			return fmt.Errorf("capture released payment links: %w", err)
		}
		if err := tx.QueryRow(ctx,
			`UPDATE payments SET reversed=true, reversed_at=now(), reversed_by=$2
			   WHERE id=$1 AND NOT reversed RETURNING amount, method, paid_on`, id, reversedBy).
			Scan(&delAmt, &delMethod, &delOn); err != nil {
			if err == pgx.ErrNoRows {
				return errPaymentNotFound
			}
			return err
		}
		deleted = true
		if _, err := tx.Exec(ctx, `DELETE FROM payment_allocations WHERE payment_id=$1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM invoice_payments WHERE payment_id=$1`, id); err != nil {
			return err
		}
		// Un-stamp positions no longer covered by any payment.
		for _, rf := range refs {
			var others int
			if err := tx.QueryRow(ctx,
				`SELECT count(*) FROM payment_allocations WHERE kind=$1 AND ref_id=$2`, rf.kind, rf.id).Scan(&others); err != nil {
				return err
			}
			if others > 0 {
				continue
			}
			switch rf.kind {
			case "vehicle":
				if _, err := tx.Exec(ctx, `UPDATE vehicles SET paid=false, paid_through=NULL, updated_at=now() WHERE id=$1`, rf.id); err != nil {
					return err
				}
			case "charge":
				if _, err := tx.Exec(ctx, `UPDATE charges SET paid=false WHERE id=$1 AND vehicle_id IS NULL`, rf.id); err != nil {
					return err
				}
			}
		}
		// Give back the amount to each invoice this payment covered.
		for _, ip := range invPays {
			if _, err := tx.Exec(ctx,
				`UPDATE invoices SET paid_amount = GREATEST(0, paid_amount - $1) WHERE id=$2`, ip.amount, ip.invoiceID); err != nil {
				return err
			}
		}
		// Reversal trail commits with the reversal (atomic) — the retained-record
		// Storno and its audit row are inseparable (BAO §131).
		if err := h.reopenUncoveredVehiclesTx(r, tx, vehicleIDs); err != nil {
			return err
		}
		if err := h.reopenPaymentBankTransactionsTx(r, tx, id, bankIDs); err != nil {
			return err
		}
		// Preserve the released links in the same transaction, not as extra money.
		return h.auditChangeTx(ctx, tx, r, "update", "payment", id, fmt.Sprintf(
			"Zahlung storniert: %.2f € (%s, %s) – Datensatz bleibt erhalten, Zuordnungen zurückgesetzt",
			delAmt, delMethod, delOn.Format("2006-01-02")),
			map[string]any{
				"reversed":                  map[string]any{"old": false, "new": true},
				"released_allocations":      releasedAllocations,
				"released_invoice_payments": releasedInvoicePayments,
			})
	})
	if errors.Is(txErr, errPeriodManagedPayment) {
		writeError(w, http.StatusConflict, periodPaymentHistoryMessage)
		return
	}
	if errors.Is(txErr, ErrTaskBusy) {
		writeError(w, http.StatusConflict, "Diese Kontobuchung wird gerade bearbeitet – bitte erneut versuchen")
		return
	}
	if isRetryableTxError(txErr) {
		// Rolled back atomically by Postgres — nothing was reversed; safe to repeat.
		// Keep this ahead of the generic settlement-conflict response.
		writeError(w, http.StatusConflict, "Gleichzeitige Änderung an dieser Zahlung – bitte erneut versuchen")
		return
	}
	if writeSettlementConflict(w, txErr) {
		return
	}
	if errors.Is(txErr, errPaymentNotFound) || (txErr == nil && !deleted) {
		writeError(w, http.StatusNotFound, "payment not found")
		return
	}
	if txErr != nil {
		serverError(w, r, "could not delete payment", txErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "reversed"})
}

var errPaymentNotFound = fmt.Errorf("payment not found")

// Use the same bank-before-person lock order as assignment. Try-locks make an
// overlapping correction a retryable conflict instead of a lock cycle.
func lockPaymentBankTransactionsTx(ctx context.Context, tx pgx.Tx, paymentID int64) ([]int64, error) {
	rows, err := tx.Query(ctx, `SELECT id FROM bank_transactions WHERE payment_id=$1 ORDER BY id`, paymentID)
	if err != nil {
		return nil, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		if err := lockBankTransactionTx(ctx, tx, id); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

func (h *Handler) reopenPaymentBankTransactionsTx(r *http.Request, tx pgx.Tx, paymentID int64, ids []int64) error {
	for _, id := range ids {
		var personID, resolvedBy *int64
		var resolvedAt *time.Time
		err := tx.QueryRow(r.Context(),
			`SELECT person_id, resolved_at, resolved_by FROM bank_transactions
			  WHERE id=$1 AND payment_id=$2 AND status='zugeordnet' FOR UPDATE`, id, paymentID).
			Scan(&personID, &resolvedAt, &resolvedBy)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		// Keep the old payment ID as history and as the next assignment's generation.
		if _, err := tx.Exec(r.Context(),
			`UPDATE bank_transactions SET status='offen', person_id=NULL, resolved_at=NULL, resolved_by=NULL WHERE id=$1`, id); err != nil {
			return err
		}
		if err := h.auditChangeTx(r.Context(), tx, r, "update", "bank_transaction", id,
			"Kontobuchung nach Zahlungsstorno wieder offen", diffFields(
				map[string]any{"status": "zugeordnet", "person_id": personID, "resolved_at": resolvedAt, "resolved_by": resolvedBy},
				map[string]any{"status": "offen", "person_id": nil, "resolved_at": nil, "resolved_by": nil})); err != nil {
			return err
		}
	}
	return nil
}

var errPeriodManagedPayment = errors.New("payment is managed by a period settlement")

// OpenItems returns a person's open individually-owed positions (for the payment
// dialog's selection list).
func (h *Handler) OpenItems(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	items, err := h.openOwedItems(r, id)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	type openItem struct {
		Kind  string  `json:"kind"`
		ID    int64   `json:"id"`
		Label string  `json:"label"`
		Owed  float64 `json:"owed"`
		// DueFrom is set for a charge dated ahead: only an explicit choice pays it.
		DueFrom string `json:"due_from,omitempty"`
	}
	out := make([]openItem, 0, len(items))
	until := models.DayAfter(h.now())
	for _, it := range items {
		item := openItem{Kind: it.Kind, ID: it.ID, Label: it.Label, Owed: it.LineTotal}
		if it.Kind == "charge" && !it.Date.Before(until) {
			item.DueFrom = it.Date.Format("2006-01-02")
		}
		out = append(out, item)
	}
	writeJSON(w, http.StatusOK, out)
}

// personCredit returns a person's Guthaben: the true overpayment, money received
// beyond everything owed (rent + all charges + recurring). Not the unallocated
// remainder — costs that settle without an allocation (vehicle-bound charges,
// Pauschale/recurring periods) must not look like credit.
// ApplyCredit stamps a person's currently-open items (oldest first) that their
// payments already cover but which weren't stamped yet — i.e. draws down the
// Guthaben. The budget is the paid amount minus the cost already covered
// (Aufgelaufen − offene Posten), so items are stamped only up to what was really
// paid. Each stamped item is linked to the person's latest payment for revert.
func (h *Handler) ApplyCredit(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	ctx := r.Context()
	items, err := h.openOwedItems(r, id)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	items = h.dueItems(items)
	var invoiceOpen float64
	if err := h.Pool.QueryRow(ctx, `SELECT COALESCE(sum(total-paid_amount),0) FROM invoices
		WHERE person_id=$1 AND NOT canceled AND cancels_id IS NULL AND total-paid_amount>0.005`, id).Scan(&invoiceOpen); err != nil {
		serverError(w, r, "could not read open invoices", err)
		return
	}
	if len(items) == 0 && invoiceOpen < 0.005 {
		writeJSON(w, http.StatusOK, map[string]any{"settled": 0})
		return
	}
	accrued, err := h.personAccruedTotal(r, id)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	var openTotal, paymentsTotal float64
	for _, it := range items {
		openTotal += it.LineTotal
	}
	// Don't swallow: paymentsTotal drives the Guthaben drawdown budget below.
	if err := h.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(amount),0) FROM payments WHERE person_id=$1 AND NOT reversed`, id).Scan(&paymentsTotal); err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	var latestPayment int64
	// A missing latest payment (no rows) is not an error — it means no Guthaben to
	// apply; only a real query error should surface.
	if err := h.Pool.QueryRow(ctx, `SELECT id FROM payments WHERE person_id=$1 AND NOT reversed ORDER BY paid_on DESC, id DESC LIMIT 1`, id).Scan(&latestPayment); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		serverError(w, r, "query failed", err)
		return
	}

	// budget = money paid that isn't already tied up in non-open (covered) costs.
	// No payment to link the drawdown to → nothing to apply (and no orphan risk).
	if latestPayment == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"settled": 0})
		return
	}
	budget := round2(paymentsTotal - round2(accrued-openTotal))
	settled := 0
	var archive []int64
	txErr := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		// Serialize against CreateInvoice for this person (BIL-05).
		if err := lockInvoicePersonTx(ctx, tx, id); err != nil {
			return err
		}
		// Lock all credit receipts before any tax-year or invoice locks. Recheck
		// available value after locks; two requests must never consume it twice.
		creditIDs, err := creditPaymentIDsTx(ctx, tx, id)
		if err != nil {
			return err
		}
		usable, closed, blocked, err := openCreditTx(ctx, tx, creditIDs)
		if err != nil {
			return err
		}
		blockedUse := false
		items, err = h.openOwedItemsFrom(r, tx, id)
		if err != nil {
			return err
		}
		items = h.dueItems(items)
		accrued, err = h.personAccruedTotalFrom(r, tx, id)
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(amount),0) FROM payments WHERE person_id=$1 AND NOT reversed`, id).Scan(&paymentsTotal); err != nil {
			return err
		}
		openTotal = 0
		for _, item := range items {
			openTotal += item.LineTotal
		}
		budget = round2(paymentsTotal - round2(accrued-openTotal))
		if err := lockItemVehiclesTx(ctx, tx, items); err != nil {
			return err
		}
		for _, it := range items {
			if budget < 0.005 {
				break // no drawable Guthaben left at all
			}
			if budget+0.005 < it.LineTotal {
				continue // this item exceeds the remaining budget — later, smaller ones may still fit
			}
			// Book the drawdown against a payment that actually has enough UNSPENT value
			// (its amount minus its allocations and invoice applications), LOCKED so a
			// concurrent settlement can't double-spend the same remaining budget. Never
			// over-allocate a payment — a 1 EUR payment must not carry a 100 EUR drawdown
			// that a later reversal of that payment would then wrongly reopen (finding
			// H-01). Reversed and dedicated (period-settling) payments are not sources.
			var payID int64
			perr := tx.QueryRow(ctx, `
				SELECT p.id FROM payments p
				 WHERE p.person_id = $1 AND NOT p.reversed AND p.settles_kind IS NULL
				   AND p.id = ANY($3)
				   AND p.amount
				       - COALESCE((SELECT SUM(amount) FROM payment_allocations WHERE payment_id = p.id), 0)
				       - COALESCE((SELECT SUM(amount) FROM invoice_payments   WHERE payment_id = p.id), 0)
				       >= $2 - 0.005
				 ORDER BY p.id = ANY($4), p.paid_on, p.id
				 LIMIT 1
				 FOR UPDATE OF p`, id, it.LineTotal, creditIDs, closed).Scan(&payID)
			if errors.Is(perr, pgx.ErrNoRows) {
				continue // no single payment covers this item — split credit stays unsettled
			}
			if perr != nil {
				return perr
			}
			// The WHERE above computed the balance from a snapshot; now that the row lock
			// is held, re-read the payment's CURRENT remaining — a concurrent settlement
			// may have committed an allocation against it while we waited for the lock
			// (the lock alone doesn't re-check the aggregate) — and skip it if it can no
			// longer cover the item, so we never over-allocate (finding H-01).
			var remaining float64
			if rerr := tx.QueryRow(ctx, `
				SELECT p.amount
				       - COALESCE((SELECT SUM(amount) FROM payment_allocations WHERE payment_id = p.id), 0)
				       - COALESCE((SELECT SUM(amount) FROM invoice_payments   WHERE payment_id = p.id), 0)
				  FROM payments p WHERE p.id = $1`, payID).Scan(&remaining); rerr != nil {
				return rerr
			}
			if remaining+0.005 < it.LineTotal {
				continue // lost the remaining budget to a concurrent settlement
			}
			if slices.Contains(closed, payID) {
				blockedUse = true // only a receipt of a closed tax year would cover it
				continue
			}
			ok, veh, serr := settleItemTx(ctx, tx, payID, it, businessDay(h.now()))
			if serr != nil {
				return serr
			}
			if !ok {
				continue // already settled by another payment (race)
			}
			if veh > 0 {
				archive = append(archive, veh)
			}
			budget -= it.LineTotal
			settled++
		}
		invoiceCount, err := h.applyInvoiceCreditTx(r, tx, id, usable)
		if err != nil {
			return err
		}
		settled += invoiceCount
		if settled == 0 && blocked != nil {
			// Say why nothing happened, but only if the closed year is the reason.
			if !blockedUse {
				if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM invoices WHERE person_id=$1
					AND NOT canceled AND cancels_id IS NULL AND total-paid_amount>0.005)`, id).Scan(&blockedUse); err != nil {
					return err
				}
			}
			if blockedUse {
				return blocked
			}
		}
		if settled > 0 {
			// The drawdown may now span several payments, so audit the PERSON whose
			// Guthaben was applied rather than a single payment id.
			return h.auditChangeTx(ctx, tx, r, "update", "person", id,
				fmt.Sprintf("applied Guthaben to %d open position(s)", settled),
				auditSnapshot(map[string]any{"settled_positions": settled}))
		}
		return nil
	})
	if writeSettlementConflict(w, txErr) {
		return
	}
	if txErr != nil {
		serverError(w, r, "could not apply credit", txErr)
		return
	}
	for _, vid := range archive {
		h.autoArchiveIfClosed(r, vid)
	}
	h.archiveInvoiceSettledCollected(ctx, id)
	writeJSON(w, http.StatusOK, map[string]any{"settled": settled})
}
