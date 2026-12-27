//go:build integration

package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// Bank remittances run to 140 characters (more in bytes with umlauts); the stored
// note prefixes them. The former 100-byte cap made such receipts unassignable.
func TestBankAssignmentAcceptsLongRemittance(t *testing.T) {
	h := testHandler(t)
	for _, remittance := range []string{strings.Repeat("x", 90), strings.Repeat("ü", 140), strings.Repeat("ä", 400)} {
		pid := createIntegrationPerson(t, h)
		bankID := bankIntegrityFixture(t, h)
		if _, err := h.Pool.Exec(t.Context(), `UPDATE bank_transactions SET remittance=$2 WHERE id=$1`, bankID, remittance); err != nil {
			t.Fatal(err)
		}
		w := callJSONRaw(h, h.AssignBankTransaction, http.MethodPost, "/api/bank-transactions/x/assign", strconv.FormatInt(bankID, 10),
			fmt.Sprintf(`{"person_id":%d}`, pid))
		if w.Code != http.StatusOK {
			t.Fatalf("assign with %d-character remittance: %d %s", len([]rune(remittance)), w.Code, w.Body.String())
		}
		if got := integrityCount(t, h, `SELECT count(*) FROM payments WHERE person_id=$1 AND amount=50 AND note LIKE 'Kontoauszug: %'`, pid); got != 1 {
			t.Errorf("booked payments = %d, want 1", got)
		}
	}
}

// The deposit note is validated on its own, then prefixed for the payment: a note
// the form accepts must never fail because of that prefix.
func TestDepositWithholdingAcceptsLongestNote(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	depositIntegrityBook(t, h, pid, `{"kind":"erhalten","amount":200}`)
	for _, note := range []string{strings.Repeat("x", 90), strings.Repeat("x", maxNoteLen), strings.Repeat("ü", maxNoteLen/2)} {
		depositIntegrityBook(t, h, pid, fmt.Sprintf(`{"kind":"einbehalten","amount":10,"note":%q}`, note))
	}
	if got := integrityCount(t, h, `SELECT count(*) FROM payments WHERE person_id=$1 AND octet_length(note) <= $2`, pid, maxNoteLen); got != 3 {
		t.Errorf("payments with a note inside the cap = %d, want 3", got)
	}
}

func saveAgreementRaw(h *Handler, id, pid int64, body map[string]any) *httptest.ResponseRecorder {
	raw, _ := json.Marshal(body)
	if id == 0 {
		return callJSONRaw(h, h.CreateAgreement, http.MethodPost, "/api/persons/x/agreements", strconv.FormatInt(pid, 10), string(raw))
	}
	return callJSONRaw(h, h.UpdateAgreement, http.MethodPut, "/api/agreements/x", strconv.FormatInt(id, 10), string(raw))
}

func boundVehicles(t *testing.T, h *Handler, agreementID int64) int {
	t.Helper()
	return integrityCount(t, h, `SELECT count(*) FROM flat_rate_period_vehicles WHERE period_id=$1`, agreementID)
}

func latestAgreement(t *testing.T, h *Handler, pid int64) (id int64) {
	t.Helper()
	if err := h.Pool.QueryRow(t.Context(), `SELECT max(id) FROM flat_rate_periods WHERE person_id=$1`, pid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// Adding a new vehicle to a Pauschale covering ALL vehicles used to bind it to the
// new one alone: every other vehicle then owed its own rent again.
func TestPersonWideAgreementStaysPersonWideWithNewVehicle(t *testing.T) {
	h := testHandler(t)
	pid, _, cat := seasonFixture(t, h, "")
	start := firstOfMonthMonthsAgo(2).Format(dateLayout)
	id := mkAgreement(t, h, pid, 100, "monthly", start)
	// A settled Pauschale freezes its membership; a new vehicle does not change it.
	setAgreementPeriodPaidT(t, h, id, start[:7], true)
	before := personStatsT(t, h, pid).Balance

	body := map[string]any{"amount": 100, "period": "monthly", "start_date": start, "vehicle_ids": []int64{},
		"new_vehicles": []map[string]any{{"category_id": cat, "label": "Neu"}}}
	if w := saveAgreementRaw(h, id, pid, body); w.Code != http.StatusOK {
		t.Fatalf("update: %d %s", w.Code, w.Body.String())
	}
	if got := boundVehicles(t, h, id); got != 0 {
		t.Errorf("person-wide Pauschale narrowed to %d vehicle(s)", got)
	}
	if got := integrityCount(t, h, `SELECT count(*) FROM vehicles WHERE person_id=$1 AND label='Neu'`, pid); got != 1 {
		t.Errorf("new vehicles = %d, want 1", got)
	}
	if after := personStatsT(t, h, pid).Balance; math.Abs(after-before) > 0.005 {
		t.Errorf("balance moved from %.2f to %.2f", before, after)
	}
}

func TestAgreementNewVehicleScope(t *testing.T) {
	h := testHandler(t)
	pid, _, cat := seasonFixture(t, h, "")
	start := firstOfMonthMonthsAgo(1).Format(dateLayout)
	body := map[string]any{"amount": 40, "period": "monthly", "start_date": start, "vehicle_ids": []int64{},
		"new_vehicles": []map[string]any{{"category_id": cat, "label": "A"}}}

	// A new Pauschale with only new vehicles covers just those.
	if w := saveAgreementRaw(h, 0, pid, body); w.Code != http.StatusOK && w.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := latestAgreement(t, h, pid)
	if got := boundVehicles(t, h, id); got != 1 {
		t.Fatalf("new-vehicle Pauschale binds %d, want 1", got)
	}
	// Replacing its only vehicle by a new one keeps it scoped, too.
	if w := saveAgreementRaw(h, id, pid, body); w.Code != http.StatusOK {
		t.Fatalf("swap: %d %s", w.Code, w.Body.String())
	}
	if got := boundVehicles(t, h, id); got != 1 {
		t.Errorf("swapped Pauschale binds %d, want 1", got)
	}

	// A person-wide Pauschale must not grow over a vehicle's own Pauschale just
	// because the request also creates a vehicle.
	pid2, vid2, cat2 := seasonFixture(t, h, "")
	wideEnd := firstOfMonthMonthsAgo(6).AddDate(0, 0, -1).Format(dateLayout)
	wide := map[string]any{"amount": 40, "period": "monthly", "start_date": "2025-12-01", "end_date": wideEnd}
	if w := saveAgreementRaw(h, 0, pid2, wide); w.Code >= 300 {
		t.Fatalf("person-wide: %d %s", w.Code, w.Body.String())
	}
	wideID := latestAgreement(t, h, pid2)
	if w := saveAgreementRaw(h, 0, pid2, map[string]any{"amount": 40, "period": "monthly", "start_date": start, "vehicle_ids": []int64{vid2}}); w.Code >= 300 {
		t.Fatalf("own Pauschale: %d %s", w.Code, w.Body.String())
	}
	delete(wide, "end_date")
	wide["new_vehicles"] = []map[string]any{{"category_id": cat2, "label": "B"}}
	if w := saveAgreementRaw(h, wideID, pid2, wide); w.Code != http.StatusConflict {
		t.Errorf("overlapping person-wide Pauschale: %d %s, want 409", w.Code, w.Body.String())
	}
}

// invoicedVehicleFixture has one vehicle at 60 a month whose rent is invoiced for
// the three months before the current one.
func invoicedVehicleFixture(t *testing.T, h *Handler) (pid, vid int64) {
	t.Helper()
	pid, vid, _ = seasonFixture(t, h, "")
	withAddress(t, h, pid)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET start_date=$2 WHERE id=$1`, vid, firstOfMonthMonthsAgo(3).Format(dateLayout)); err != nil {
		t.Fatal(err)
	}
	if iv := mustInvoice(t, h, pid); math.Abs(iv.Subtotal-180) > 0.005 {
		t.Fatalf("fixture invoice = %.2f, want 180", iv.Subtotal)
	}
	return pid, vid
}

// Months invoiced as a vehicle's own rent must not be billed again by a Pauschale
// reaching back over them.
func TestAgreementOverInvoicedMonthsRejected(t *testing.T) {
	h := testHandler(t)
	thisMonth := firstOfMonthMonthsAgo(0)
	for _, bound := range []bool{true, false} {
		pid, vid := invoicedVehicleFixture(t, h)
		body := map[string]any{"amount": 200, "period": "monthly", "start_date": firstOfMonthMonthsAgo(2).Format(dateLayout)}
		if bound {
			body["vehicle_ids"] = []int64{vid}
		}
		w := saveAgreementRaw(h, 0, pid, body)
		if w.Code != http.StatusConflict {
			t.Fatalf("bound=%v: Pauschale over invoiced months: %d %s, want 409", bound, w.Code, w.Body.String())
		}
		if want := thisMonth.Format("02.01.2006"); !strings.Contains(w.Body.String(), want) {
			t.Errorf("message must name the first possible start %s: %s", want, w.Body.String())
		}
		// Mid-month over an invoiced month is still an overlap.
		body["start_date"] = firstOfMonthMonthsAgo(1).AddDate(0, 0, 14).Format(dateLayout)
		if w := saveAgreementRaw(h, 0, pid, body); w.Code != http.StatusConflict {
			t.Errorf("bound=%v: mid-month overlap: %d, want 409", bound, w.Code)
		}
		// From the first free month it is fine …
		body["start_date"] = thisMonth.Format(dateLayout)
		if w := saveAgreementRaw(h, 0, pid, body); w.Code >= 300 {
			t.Fatalf("bound=%v: free start: %d %s", bound, w.Code, w.Body.String())
		}
		id := latestAgreement(t, h, pid)
		// … a later edit is not blocked by the old invoice …
		body["note"] = "Notiz"
		if w := saveAgreementRaw(h, id, pid, body); w.Code != http.StatusOK {
			t.Errorf("bound=%v: note edit: %d %s", bound, w.Code, w.Body.String())
		}
		// … but moving the start back over it is.
		body["start_date"] = firstOfMonthMonthsAgo(1).Format(dateLayout)
		if w := saveAgreementRaw(h, id, pid, body); w.Code != http.StatusConflict {
			t.Errorf("bound=%v: start moved over invoiced month: %d, want 409", bound, w.Code)
		}
	}
}

func TestAgreementOverInvoicedMonthsAllowedWhenNotDoubleBilled(t *testing.T) {
	h := testHandler(t)
	start := firstOfMonthMonthsAgo(2).Format(dateLayout)

	// A canceled invoice bills nothing.
	pid, vid := invoicedVehicleFixture(t, h)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE invoices SET canceled=true WHERE person_id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	if w := saveAgreementRaw(h, 0, pid, map[string]any{"amount": 200, "period": "monthly", "start_date": start, "vehicle_ids": []int64{vid}}); w.Code >= 300 {
		t.Errorf("canceled invoice: %d %s", w.Code, w.Body.String())
	}

	// A Pauschale already overlapping (saved before this rule) stays editable.
	pid, _ = invoicedVehicleFixture(t, h)
	var id int64
	if err := h.Pool.QueryRow(t.Context(), `INSERT INTO flat_rate_periods (person_id, amount, period, start_date, note)
		VALUES ($1, 200, 'monthly', $2, '') RETURNING id`, pid, start).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if w := saveAgreementRaw(h, id, pid, map[string]any{"amount": 200, "period": "monthly", "start_date": start, "note": "x"}); w.Code != http.StatusOK {
		t.Errorf("note on an old overlap: %d %s", w.Code, w.Body.String())
	}
}

type prepaidRow struct {
	amount float64
	paidOn string
	n      int
}

func prepaidPayments(t *testing.T, h *Handler, kind string, ref int64) (r prepaidRow) {
	t.Helper()
	if err := h.Pool.QueryRow(t.Context(), `SELECT count(*), COALESCE(sum(amount),0), COALESCE(min(paid_on)::text,'')
		FROM payments WHERE settles_kind=$1 AND settles_ref=$2`, kind, ref).Scan(&r.n, &r.amount, &r.paidOn); err != nil {
		t.Fatal(err)
	}
	return r
}

func bookPrepaid(t *testing.T, h *Handler) (booked, skipped int) {
	t.Helper()
	booked, skipped, err := h.BookPrepaidPeriods(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return booked, skipped
}

func setPeriodPaid(t *testing.T, h *Handler, kind string, ref int64, key string, paid bool) {
	t.Helper()
	handler := h.SetAgreementPeriodPaid
	if kind == "recurring" {
		handler = h.SetRecurringChargePeriodPaid
	}
	if w := periodHistoryRequest(t, handler, ref, map[string]any{"period_key": key, "paid": paid}); w.Code != http.StatusOK {
		t.Fatalf("%s %s paid=%v: %d %s", kind, key, paid, w.Code, w.Body.String())
	}
}

// A period paid in full while running is booked once it is complete, dated on the
// day it was marked, by whoever marked it, exactly once and without moving the balance.
func TestPrepaidPeriodBookedAfterCompletion(t *testing.T) {
	for _, kind := range []string{"agreement", "recurring"} {
		t.Run(kind, func(t *testing.T) {
			h := testHandler(t)
			pid := createIntegrationPerson(t, h)
			start := firstOfMonthMonthsAgo(0)
			key, today := start.Format("2006-01"), time.Now().Format(dateLayout)
			var ref, uid int64
			mark := h.SetAgreementPeriodPaid
			if kind == "agreement" {
				ref = mkAgreement(t, h, pid, 30, "monthly", start.Format(dateLayout))
			} else {
				ref, mark = mkRecurring(t, h, pid, 30, start.Format(dateLayout)), h.SetRecurringChargePeriodPaid
			}
			if err := h.Pool.QueryRow(t.Context(), `INSERT INTO users (username, password_hash) VALUES ($1,'x') RETURNING id`, "marks-"+kind).Scan(&uid); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if _, err := h.Pool.Exec(context.Background(), `DELETE FROM users WHERE id=$1`, uid); err != nil {
					t.Error(err)
				}
			})
			// Marked, set back to open, marked again: only the last mark counts.
			setPeriodPaid(t, h, kind, ref, key, true)
			setPeriodPaid(t, h, kind, ref, key, false)
			bookPrepaid(t, h)
			if w := periodHistoryRequest(t, func(w http.ResponseWriter, r *http.Request) {
				mark(w, r.WithContext(auth.ContextWithUser(r.Context(), &models.User{ID: uid, Username: "marks-" + kind})))
			}, ref, map[string]any{"period_key": key, "paid": true}); w.Code != http.StatusOK {
				t.Fatalf("mark: %d %s", w.Code, w.Body.String())
			}
			bookPrepaid(t, h)
			if r := prepaidPayments(t, h, kind, ref); r.n != 0 {
				t.Fatalf("running period already booked: %+v", r)
			}

			h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
			before := personStatsT(t, h, pid).Balance
			for range 2 {
				bookPrepaid(t, h)
			}
			if r := prepaidPayments(t, h, kind, ref); r.n != 1 || math.Abs(r.amount-30) > 0.005 || r.paidOn != today {
				t.Errorf("booked %+v, want one payment of 30 on %s", r, today)
			}
			if got := integrityCount(t, h, `SELECT count(*) FROM payments WHERE settles_kind=$1 AND settles_ref=$2 AND created_by=$3`, kind, ref, uid); got != 1 {
				t.Error("the payment must name who marked the period")
			}
			if after := personStatsT(t, h, pid).Balance; math.Abs(after-before) > 0.005 {
				t.Errorf("balance moved from %.2f to %.2f", before, after)
			}
			if got := integrityCount(t, h, `SELECT count(*) FROM audit_log a JOIN payments p ON a.entity='payment' AND a.entity_id=p.id AND a.action='create'
				WHERE p.settles_kind=$1 AND p.settles_ref=$2`, kind, ref); got != 1 {
				t.Errorf("audit entries = %d, want 1", got)
			}
		})
	}
}

func TestPrepaidPeriodNotBooked(t *testing.T) {
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	later := func() time.Time { return start.AddDate(0, 1, 2) }
	newAgreement := func(t *testing.T, months int) (*Handler, int64, int64) {
		h := testHandler(t)
		pid := createIntegrationPerson(t, h)
		return h, pid, mkAgreement(t, h, pid, 30, "monthly", firstOfMonthMonthsAgo(months).Format(dateLayout))
	}
	assertNone := func(t *testing.T, h *Handler, kind string, ref int64) {
		t.Helper()
		if r := prepaidPayments(t, h, kind, ref); r.n != 0 {
			t.Errorf("must stay unbooked, got %+v", r)
		}
	}

	t.Run("set back to open", func(t *testing.T) {
		h, _, id := newAgreement(t, 0)
		setPeriodPaid(t, h, "agreement", id, key, true)
		setPeriodPaid(t, h, "agreement", id, key, false)
		h.Now = later
		bookPrepaid(t, h)
		assertNone(t, h, "agreement", id)
	})
	t.Run("whole charge set back to open", func(t *testing.T) {
		h := testHandler(t)
		id := mkRecurring(t, h, createIntegrationPerson(t, h), 30, start.Format(dateLayout))
		setPeriodPaid(t, h, "recurring", id, key, true)
		if w := periodHistoryRequest(t, h.SetRecurringChargePaid, id, map[string]any{"paid": false}); w.Code != http.StatusOK {
			t.Fatalf("reset: %d %s", w.Code, w.Body.String())
		}
		// A flag without a mark of its own, as migration 077 wrote them.
		if _, err := h.Pool.Exec(t.Context(), `UPDATE recurring_charges SET paid_periods=ARRAY[$2] WHERE id=$1`, id, key); err != nil {
			t.Fatal(err)
		}
		h.Now = later
		bookPrepaid(t, h)
		assertNone(t, h, "recurring", id)
	})
	t.Run("old master switch split into periods", func(t *testing.T) {
		h, _, id := newAgreement(t, 2)
		if _, err := h.Pool.Exec(t.Context(), `UPDATE flat_rate_periods SET paid=true WHERE id=$1`, id); err != nil {
			t.Fatal(err)
		}
		// Opening one month writes all others, the running one included, as flags.
		setPeriodPaid(t, h, "agreement", id, firstOfMonthMonthsAgo(2).Format("2006-01"), false)
		if got := integrityCount(t, h, `SELECT count(*) FROM flat_rate_period_payments WHERE period_id=$1`, id); got != 2 {
			t.Fatalf("flags = %d, want 2", got)
		}
		h.Now = later
		bookPrepaid(t, h)
		assertNone(t, h, "agreement", id)
	})
	t.Run("invoiced", func(t *testing.T) {
		h, pid, id := newAgreement(t, 0)
		withAddress(t, h, pid)
		chargeFor(t, h, pid, 10)
		iv := createInvoice(t, h, pid)
		setPeriodPaid(t, h, "agreement", id, key, true)
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO invoice_source (invoice_id, kind, ref_id, period_key) VALUES ($1,'agreement',$2,$3)`, iv.ID, id, key); err != nil {
			t.Fatal(err)
		}
		h.Now = later
		bookPrepaid(t, h)
		assertNone(t, h, "agreement", id)
	})
	t.Run("closed tax year", func(t *testing.T) {
		h, _, id := newAgreement(t, 0)
		setPeriodPaid(t, h, "agreement", id, key, true)
		h.Now = later
		integrityLockTaxYear(t, h, time.Now().Year())
		if booked, skipped := bookPrepaid(t, h); booked != 0 || skipped < 1 {
			t.Errorf("booked=%d skipped=%d, want 0 and at least 1", booked, skipped)
		}
		assertNone(t, h, "agreement", id)
	})
}
