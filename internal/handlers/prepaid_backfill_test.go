//go:build integration

package handlers

import (
	"context"
	"testing"
	"time"
)

// An old invoice position without a period billed the rent up to the vehicle's end
// date of that time. Moving the end later must not add days nobody invoiced.
func TestLegacyInvoiceKeepsItsBilledEnd(t *testing.T) {
	h := testHandler(t)
	pid, vid := invoicedVehicleFixture(t, h)
	first := firstOfMonthMonthsAgo(3)
	oldEnd := first.AddDate(0, 1, -1) // the first of three months only
	for _, q := range []string{
		`DELETE FROM invoice_source WHERE kind='vehicle' AND ref_id=$1 AND period_key <> (SELECT min(period_key) FROM invoice_source WHERE kind='vehicle' AND ref_id=$1)`,
		`UPDATE invoice_source SET period_key='' WHERE kind='vehicle' AND ref_id=$1`,
	} {
		if _, err := h.Pool.Exec(t.Context(), q, vid); err != nil {
			t.Fatal(err)
		}
	}
	setEnd := func(from, to *time.Time) {
		if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET end_date=$2 WHERE id=$1`, vid, to); err != nil {
			t.Fatal(err)
		}
		if from == nil && to != nil {
			return // the state at the time of the invoice, not a change after it
		}
		if err := auditExec(t.Context(), h.Pool, 0, "test", "update", "vehicle", vid, "Ende",
			diffFields(map[string]any{"end_date": auditDate(from)}, map[string]any{"end_date": auditDate(to)})); err != nil {
			t.Fatal(err)
		}
	}
	setEnd(nil, &oldEnd)
	if w := saveAgreementRaw(h, 0, pid, map[string]any{"amount": 200, "period": "monthly", "vehicle_ids": []int64{vid},
		"start_date": firstOfMonthMonthsAgo(0).Format(dateLayout)}); w.Code >= 300 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	want := 60 + runningCost(h, 200)
	assertBalance(t, h, pid, "vehicle as invoiced", want)
	shorter := first.AddDate(0, 0, 9)
	setEnd(&oldEnd, &shorter)
	assertBalance(t, h, pid, "end moved earlier", want)
	setEnd(&shorter, nil)
	assertBalance(t, h, pid, "end removed", want)
}

// A running period marked paid by hand counts as prepaid also when the old master
// switch had left a flag there before.
func TestPrepaidMarkOnInheritedFlagIsBooked(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	id := mkAgreement(t, h, pid, 30, "monthly", firstOfMonthMonthsAgo(0).Format(dateLayout))
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO flat_rate_period_payments (period_id, period_key, created_at)
		VALUES ($1,$2,now() - interval '1 hour')`, id, key); err != nil {
		t.Fatal(err)
	}
	setPeriodPaid(t, h, "agreement", id, key, true)
	h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
	bookPrepaid(t, h)
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != time.Now().Format(dateLayout) {
		t.Errorf("booked %+v, want one payment dated today", r)
	}
}

// The one-time backfill books with the current date. It must leave a prepaid period
// to the job that knows the real one, above all when that job declined it.
func TestBackfillLeavesPrepaidPeriodsAlone(t *testing.T) {
	for _, kind := range []string{"agreement", "recurring"} {
		t.Run(kind, func(t *testing.T) {
			h := testHandler(t)
			pid := createIntegrationPerson(t, h)
			start := firstOfMonthMonthsAgo(0)
			key := start.Format("2006-01")
			var id int64
			if kind == "agreement" {
				id = mkAgreement(t, h, pid, 30, "monthly", start.Format(dateLayout))
			} else {
				id = mkRecurring(t, h, pid, 30, start.Format(dateLayout))
			}
			setPeriodPaid(t, h, kind, id, key, true)
			h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
			if err := h.BackfillPeriodPayments(t.Context()); err != nil {
				t.Fatal(err)
			}
			if r := prepaidPayments(t, h, kind, id); r.n != 0 {
				t.Fatalf("backfill booked a prepaid period: %+v", r)
			}
			if booked, _ := bookPrepaid(t, h); booked < 1 || prepaidPayments(t, h, kind, id).n != 1 {
				t.Errorf("the job must still book it (booked=%d)", booked)
			}
		})
	}
}

// One period that cannot be booked must not hold up the others.
func TestPrepaidBookingContinuesAfterAnError(t *testing.T) {
	h := testHandler(t)
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	var ids []int64
	for range 2 {
		id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start.Format(dateLayout))
		setPeriodPaid(t, h, "agreement", id, key, true)
		ids = append(ids, id)
	}
	for _, q := range []string{
		`CREATE OR REPLACE FUNCTION test_refuse_first() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
		   IF NEW.settles_ref = TG_ARGV[0]::bigint THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $f$`,
		`CREATE TRIGGER test_refuse_first BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION test_refuse_first('` + itoa(ids[0]) + `')`,
	} {
		if _, err := h.Pool.Exec(t.Context(), q); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		if _, err := h.Pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS test_refuse_first ON payments; DROP FUNCTION IF EXISTS test_refuse_first()`); err != nil {
			t.Error(err)
		}
	})
	h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
	if _, _, err := h.BookPrepaidPeriods(t.Context()); err == nil {
		t.Error("the refused booking must be reported")
	}
	if n := prepaidPayments(t, h, "agreement", ids[1]).n; n != 1 {
		t.Errorf("second person's payments = %d, want 1", n)
	}
}
