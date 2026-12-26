//go:build integration

package handlers

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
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
	// The log reaches back before the invoice, so it holds every change since.
	logBefore := func(id int64) {
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, created_at)
			SELECT 'create','vehicle',$1,'Gefährt', min(i.created_at) - interval '1 day' FROM invoices i WHERE i.person_id=$2`, id, pid); err != nil {
			t.Fatal(err)
		}
	}
	logBefore(vid)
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

// refusePaymentsFor makes the database refuse payments for one agreement or charge, until
// the returned function is called or the test ends.
func refusePaymentsFor(t *testing.T, h *Handler, id int64) (accept func()) {
	t.Helper()
	accept = func() {
		if _, err := h.Pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS test_refuse_first ON payments; DROP FUNCTION IF EXISTS test_refuse_first()`); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(accept)
	for _, q := range []string{
		`CREATE OR REPLACE FUNCTION test_refuse_first() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
		   IF NEW.settles_ref = TG_ARGV[0]::bigint THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $f$`,
		`CREATE TRIGGER test_refuse_first BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION test_refuse_first('` + itoa(id) + `')`,
	} {
		if _, err := h.Pool.Exec(t.Context(), q); err != nil {
			t.Fatal(err)
		}
	}
	return accept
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
	refusePaymentsFor(t, h, ids[0])
	h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
	if _, _, err := h.BookPrepaidPeriods(t.Context()); err == nil {
		t.Error("the refused booking must be reported")
	}
	if n := prepaidPayments(t, h, "agreement", ids[1]).n; n != 1 {
		t.Errorf("second person's payments = %d, want 1", n)
	}
}

// Once the retention has removed the oldest entries, the first change still in the
// log need not be the first one after the invoice: today's end date counts then.
func TestLegacyInvoiceIgnoresAnIncompleteLog(t *testing.T) {
	h := testHandler(t)
	_, vid := invoicedVehicleFixture(t, h)
	var got time.Time
	end := firstOfMonthMonthsAgo(1).AddDate(0, 0, -1)
	wrong := firstOfMonthMonthsAgo(2).AddDate(0, 0, -1)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET end_date=$2 WHERE id=$1`, vid, end); err != nil {
		t.Fatal(err)
	}
	// An invoice older than anything in the log, as after the retention has run.
	tx, err := h.Pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if err := auditExec(t.Context(), tx, 0, "test", "update", "vehicle", vid, "Ende",
		diffFields(map[string]any{"end_date": auditDate(&wrong)}, map[string]any{"end_date": auditDate(&end)})); err != nil {
		t.Fatal(err)
	}
	if err := tx.QueryRow(t.Context(), `SELECT `+billedEndSQL+` FROM vehicles v,
		(SELECT ''::text AS period_key) s, (SELECT '1990-01-01'::timestamptz AS created_at) i WHERE v.id=$1`, vid).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got.Format(dateLayout) != end.Format(dateLayout) {
		t.Errorf("billed end = %s, want today's %s", got.Format(dateLayout), end.Format(dateLayout))
	}
}

// A request that waited for its turn can write a flag that looks older than somebody
// else's mark from before the period was opened again. Only marks since then count.
func TestPrepaidMarkBeforeReopeningDoesNotCount(t *testing.T) {
	h := testHandler(t)
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start.Format(dateLayout))
	for _, paid := range []string{"true", "false"} {
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes, created_at)
			VALUES ('update','flatrate',$1,'Pauschale',
			        jsonb_build_object('period', jsonb_build_object('new',$2::text), 'paid', jsonb_build_object('new',$3::boolean)),
			        now() - interval '40 days')`, id, key, paid); err != nil {
			t.Fatal(err)
		}
	}
	setPeriodPaid(t, h, "agreement", id, key, true)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE flat_rate_period_payments SET created_at=now() - interval '41 days' WHERE period_id=$1`, id); err != nil {
		t.Fatal(err)
	}
	h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
	bookPrepaid(t, h)
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != time.Now().Format(dateLayout) {
		t.Errorf("booked %+v, want one payment dated today", r)
	}
}

// Whether a Nebenkosten period has begun is decided under the lock an edit takes.
func TestRecurringPeriodPaidRechecksStartUnderLock(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	now := time.Now()
	id := mkRecurring(t, h, pid, 30, now.Format(dateLayout))
	got := waitForPersonLock(t, h, pid, func() int {
		return periodHistoryRequest(t, h.SetRecurringChargePeriodPaid, id, map[string]any{"period_key": now.Format("2006-01"), "paid": true}).Code
	}, func(tx pgx.Tx) {
		if _, err := tx.Exec(t.Context(), `UPDATE recurring_charges SET start_date=$2 WHERE id=$1`, id, now.AddDate(0, 0, 1).Format(dateLayout)); err != nil {
			t.Fatal(err)
		}
	})
	if got != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", got)
	}
	if n := integrityCount(t, h, `SELECT COALESCE(cardinality(paid_periods),0) FROM recurring_charges WHERE id=$1`, id); n != 0 {
		t.Errorf("paid periods = %d, want 0", n)
	}
}

// A mark from before the period began (written before that check existed) is no
// evidence of a payment: nothing books it.
func TestPrepaidMarkBeforeStartIsNotBooked(t *testing.T) {
	h := testHandler(t)
	now := time.Now()
	id := mkRecurring(t, h, createIntegrationPerson(t, h), 30, now.Format(dateLayout))
	setPeriodPaid(t, h, "recurring", id, now.Format("2006-01"), true)
	next := now.AddDate(0, 0, 1)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE recurring_charges SET start_date=$2, paid_periods=ARRAY[$3] WHERE id=$1`,
		id, next.Format(dateLayout), now.Format("2006-01")); err != nil {
		t.Fatal(err)
	}
	h.Now = func() time.Time { return firstOfMonthMonthsAgo(0).AddDate(0, 2, 2) }
	bookPrepaid(t, h)
	if err := h.BackfillPeriodPayments(t.Context()); err != nil {
		t.Fatal(err)
	}
	if r := prepaidPayments(t, h, "recurring", id); r.n != 0 {
		t.Errorf("booked %+v, want nothing", r)
	}
}

// Opening the whole Pauschale again leaves no entry that names the period. The mark
// made after it still is the one that counts.
func TestPrepaidMarkAfterWholeAgreementReopened(t *testing.T) {
	h := testHandler(t)
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start.Format(dateLayout))
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes, created_at)
		VALUES ('update','flatrate',$1,'Pauschale',
		        jsonb_build_object('period', jsonb_build_object('new',$2::text), 'paid', jsonb_build_object('new',true)),
		        now() - interval '40 days')`, id, key); err != nil {
		t.Fatal(err)
	}
	if w := periodHistoryRequest(t, h.SetAgreementPaid, id, map[string]any{"paid": false}); w.Code != http.StatusOK {
		t.Fatalf("reopen: %d %s", w.Code, w.Body.String())
	}
	setPeriodPaid(t, h, "agreement", id, key, true)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE flat_rate_period_payments SET created_at=now() - interval '41 days' WHERE period_id=$1`, id); err != nil {
		t.Fatal(err)
	}
	h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
	bookPrepaid(t, h)
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != time.Now().Format(dateLayout) {
		t.Errorf("booked %+v, want one payment dated today", r)
	}
}

// A request that waits past midnight is accepted on the new day although its
// transaction began on the old one. The day it was accepted counts.
func TestPrepaidMarkCountsOnTheDayItWasAccepted(t *testing.T) {
	for _, kind := range []string{"agreement", "recurring"} {
		t.Run(kind, func(t *testing.T) {
			h := testHandler(t)
			pid := createIntegrationPerson(t, h)
			accepted := time.Now().AddDate(0, 0, 1)
			start := accepted.Format(dateLayout)
			var id int64
			if kind == "agreement" {
				id = mkAgreement(t, h, pid, 30, "monthly", start)
			} else {
				id = mkRecurring(t, h, pid, 30, start)
			}
			h.Now = func() time.Time { return accepted }
			setPeriodPaid(t, h, kind, id, accepted.Format("2006-01"), true)
			h.Now = func() time.Time { return firstOfMonthMonthsAgo(0).AddDate(0, 2, 2) }
			bookPrepaid(t, h)
			if r := prepaidPayments(t, h, kind, id); r.n != 1 || r.paidOn != start {
				t.Errorf("booked %+v, want one payment dated %s", r, start)
			}
		})
	}
}

// Requests get the person lock in another order than they began. The mark that wrote
// the flag last counts, also when its transaction is the older one.
func TestPrepaidMarkOrderFollowsTheLock(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	first := time.Now()
	id := mkAgreement(t, h, pid, 30, "monthly", first.Format(dateLayout))
	var clock atomic.Pointer[time.Time]
	clock.Store(&first)
	h.Now = func() time.Time { return *clock.Load() }
	key := first.Format("2006-01")
	next := first.AddDate(0, 0, 1)

	done := waitForPersonLock(t, h, pid, func() int {
		return periodHistoryRequest(t, h.SetAgreementPeriodPaid, id, map[string]any{"period_key": key, "paid": true}).Code
	}, func(tx pgx.Tx) {
		// Another request began later, got the lock first and marked the period.
		var late time.Time
		if err := h.Pool.QueryRow(t.Context(), `SELECT clock_timestamp()`).Scan(&late); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `INSERT INTO flat_rate_period_payments (period_id, period_key, created_at) VALUES ($1,$2,$3)`, id, key, late); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes, created_at)
			VALUES ('update','flatrate',$1,'Pauschale', jsonb_build_object('period', jsonb_build_object('new',$2::text),
			        'paid', jsonb_build_object('new',true), 'marked_on', jsonb_build_object('new',$3::text)), $4)`,
			id, key, first.Format(dateLayout), late); err != nil {
			t.Fatal(err)
		}
		clock.Store(&next) // midnight passes while the request waits
	})
	if done != http.StatusOK {
		t.Fatalf("status = %d, want 200", done)
	}
	if next.Format("2006-01") != key {
		t.Skip("the next day is in another month")
	}
	later := firstOfMonthMonthsAgo(0).AddDate(0, 2, 2)
	clock.Store(&later)
	bookPrepaid(t, h)
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != next.Format(dateLayout) {
		t.Errorf("booked %+v, want one payment dated %s", r, next.Format(dateLayout))
	}
}

// waitForPersonLock holds the person lock until request waits for it, runs during
// under the lock, releases it and returns the request's status.
func waitForPersonLock(t *testing.T, h *Handler, pid int64, request func() int, during func(pgx.Tx)) int {
	t.Helper()
	return waitForLock(t, h, func(tx pgx.Tx) error { return lockInvoicePersonTx(t.Context(), tx, pid) }, request, during)
}

// waitForLock is waitForPersonLock for whatever hold takes in its transaction.
func waitForLock(t *testing.T, h *Handler, hold func(pgx.Tx) error, request func() int, during func(pgx.Tx)) int {
	t.Helper()
	tx, err := h.Pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if err := hold(tx); err != nil {
		t.Fatal(err)
	}
	var backend int
	if err := tx.QueryRow(t.Context(), `SELECT pg_backend_pid()`).Scan(&backend); err != nil {
		t.Fatal(err)
	}
	code := make(chan int, 1)
	go func() { code <- request() }()
	for waited := 0; ; waited++ {
		var blocked bool
		if err := h.Pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))`, backend).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		if waited > 500 {
			t.Fatal("the request never waited for the lock")
		}
		time.Sleep(20 * time.Millisecond)
	}
	during(tx)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	return <-code
}

// Nebenkosten: the day after the wait counts there, too.
func TestRecurringMarkCountsAfterTheWait(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	first := time.Now()
	next := first.AddDate(0, 0, 1)
	id := mkRecurring(t, h, pid, 30, next.Format(dateLayout)) // begins only on the next day
	var clock atomic.Pointer[time.Time]
	clock.Store(&first)
	h.Now = func() time.Time { return *clock.Load() }
	if got := waitForPersonLock(t, h, pid, func() int {
		return periodHistoryRequest(t, h.SetRecurringChargePeriodPaid, id, map[string]any{"period_key": next.Format("2006-01"), "paid": true}).Code
	}, func(pgx.Tx) { clock.Store(&next) }); got != http.StatusOK {
		t.Fatalf("status = %d, want 200", got)
	}
	later := firstOfMonthMonthsAgo(0).AddDate(0, 2, 2)
	clock.Store(&later)
	bookPrepaid(t, h)
	if r := prepaidPayments(t, h, "recurring", id); r.n != 1 || r.paidOn != next.Format(dateLayout) {
		t.Errorf("booked %+v, want one payment dated %s", r, next.Format(dateLayout))
	}
}

// An old invoice position without a period names its days as well: no pause may
// reach back into them and shrink rent that is already invoiced.
func TestPauseStaysOutOfLegacyInvoicedDays(t *testing.T) {
	h := testHandler(t)
	_, vid := invoicedVehicleFixture(t, h)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE invoice_source SET period_key='' WHERE kind='vehicle' AND ref_id=$1
		AND period_key=(SELECT min(period_key) FROM invoice_source WHERE kind='vehicle' AND ref_id=$1)`, vid); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(t.Context(), `DELETE FROM invoice_source WHERE kind='vehicle' AND ref_id=$1 AND period_key<>''`, vid); err != nil {
		t.Fatal(err)
	}
	today := time.Now().Format(dateLayout)
	if locked, err := h.pauseLockedThrough(t.Context(), h.Pool, vid); err != nil || locked.Format(dateLayout) != today {
		t.Errorf("locked through %s (%v), want the invoice date %s", locked.Format(dateLayout), err, today)
	}
	left := firstOfMonthMonthsAgo(1).AddDate(0, 0, 9)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET end_date=$2 WHERE id=$1`, vid, left); err != nil {
		t.Fatal(err)
	}
	if locked, err := h.pauseLockedThrough(t.Context(), h.Pool, vid); err != nil || locked.Format(dateLayout) != left.Format(dateLayout) {
		t.Errorf("locked through %s (%v), want the billed end %s", locked.Format(dateLayout), err, left.Format(dateLayout))
	}
}

// Marks stored by an earlier version kept the time of the flag they found. Splitting
// the old master switch wrote that flag; only a mark made after the split counts,
// whichever transaction began first.
func TestPrepaidStoredMarkAfterSplitIsBooked(t *testing.T) {
	for _, tc := range []struct {
		name      string
		markFirst bool // the mark got the lock before the split
		want      int
	}{{"after the split", false, 1}, {"before the split", true, 0}} {
		t.Run(tc.name, func(t *testing.T) {
			h := testHandler(t)
			start := firstOfMonthMonthsAgo(0)
			key := start.Format("2006-01")
			id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start.Format(dateLayout))
			split := start.AddDate(0, 0, 14)
			if _, err := h.Pool.Exec(t.Context(), `INSERT INTO flat_rate_period_payments (period_id, period_key, created_at) VALUES ($1,$2,$3)`, id, key, split); err != nil {
				t.Fatal(err)
			}
			entry := func(period string, paid bool, at time.Time) {
				if _, err := h.Pool.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes, created_at)
					VALUES ('update','flatrate',$1,'Pauschale', jsonb_build_object('period', jsonb_build_object('new',$2::text),
					        'paid', jsonb_build_object('new',$3::boolean)), $4)`, id, period, paid, at); err != nil {
					t.Fatal(err)
				}
			}
			other := start.AddDate(0, -1, 0).Format("2006-01") // the period opened by the split
			if tc.markFirst {
				entry(key, true, split.Add(time.Second)) // began later, but came first
				entry(other, false, split)
			} else {
				entry(other, false, split)
				entry(key, true, split.Add(-time.Second)) // began earlier, but came second
			}
			h.Now = func() time.Time { return start.AddDate(0, 1, 2) }
			bookPrepaid(t, h)
			if r := prepaidPayments(t, h, "agreement", id); r.n != tc.want {
				t.Errorf("booked %+v, want %d payments", r, tc.want)
			}
		})
	}
}

// Changing the tariff in the Pauschale dialog must not reprice an old booking without
// a price of its own: its invoiced days would be worth something else.
func TestInlineTariffChangeKeepsTheInvoicedRent(t *testing.T) {
	h := testHandler(t)
	pid, vid := invoicedVehicleFixture(t, h)
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET rate=0, cost_override=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"amount": 200, "period": "monthly", "vehicle_ids": []int64{vid}, "start_date": firstOfMonthMonthsAgo(0).Format(dateLayout)}
	if w := saveAgreementRaw(h, 0, pid, body); w.Code >= 300 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	want := 3*70 + runningCost(h, 200) // the tariff's price for three invoiced months
	assertBalance(t, h, pid, "before", want)
	var other, agreement int64
	if err := h.Pool.QueryRow(t.Context(), `INSERT INTO categories (name, default_monthly_cost, default_yearly_cost) VALUES ($1, 10, 100) RETURNING id`,
		"Anders-"+itoa(vid)).Scan(&other); err != nil {
		t.Fatal(err)
	}
	if err := h.Pool.QueryRow(t.Context(), `SELECT id FROM flat_rate_periods WHERE person_id=$1`, pid).Scan(&agreement); err != nil {
		t.Fatal(err)
	}
	body["edit_vehicles"] = []map[string]any{{"id": vid, "category_id": other, "label": "Neu", "license_plate": ""}}
	if w := saveAgreementRaw(h, agreement, pid, body); w.Code >= 300 {
		t.Fatalf("update: %d %s", w.Code, w.Body.String())
	}
	if n := integrityCount(t, h, `SELECT count(*) FROM vehicles WHERE id=$1 AND category_id=$2 AND label='Neu'`, vid, other); n != 1 {
		t.Fatal("the tariff was not changed")
	}
	assertBalance(t, h, pid, "after the change of tariff", want)
	// The price fields changed their form, from "as the tariff" to 70: the log says so.
	if n := integrityCount(t, h, `SELECT count(*) FROM audit_log WHERE entity='vehicle' AND entity_id=$1
		AND (changes->'category_id'->>'new')::bigint=$2
		AND (changes->'rate'->>'old')::numeric=0 AND (changes->'rate'->>'new')::numeric=70
		AND changes->'cost_override' IS NULL`, vid, other); n != 1 {
		t.Errorf("log entries naming the price = %d, want 1", n)
	}
}

// The repair runs while the app serves requests. A period opened, extended and marked
// again meanwhile is judged by its new terms, not by those read at the start.
func TestBackfillReadsTheTermsUnderTheLock(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	start := firstOfMonthMonthsAgo(0)
	key := start.Format("2006-01")
	id := mkRecurring(t, h, pid, 30, start.Format(dateLayout))
	h.Now = func() time.Time { return start.AddDate(0, 0, 10) }
	setPeriodPaid(t, h, "recurring", id, key, true)
	stale := models.FlatRatePeriod{ID: id, PersonID: pid, Amount: 30, Period: "monthly", StartDate: start, PaidPeriods: []string{key}}
	end := start.AddDate(0, 0, 4) // as read before: already over on the 10th
	stale.EndDate = &end
	if err := h.backfillAccrualPayments(t.Context(), pid, "recurring", id, stale, h.now()); err != nil {
		t.Fatal(err)
	}
	if r := prepaidPayments(t, h, "recurring", id); r.n != 0 {
		t.Errorf("booked under the old terms: %+v", r)
	}
}

// A partial payment read at the start may be gone or replaced by the time the repair
// gets the lock. Only the mark of that moment counts.
func TestBackfillReadsPartialsUnderTheLock(t *testing.T) {
	start := firstOfMonthMonthsAgo(1)
	key := start.Format("2006-01")
	for _, kind := range []string{"agreement", "recurring"} {
		for _, tc := range []struct {
			name string
			now  *float64 // the mark when the repair gets the lock; nil: none
			want float64
		}{{"removed", nil, 0}, {"changed", floatPtr(8), 8}, {"unchanged", floatPtr(5), 5}} {
			t.Run(kind+"/"+tc.name, func(t *testing.T) {
				h := testHandler(t)
				pid := createIntegrationPerson(t, h)
				var id int64
				mark := `INSERT INTO flat_rate_period_payments (period_id, period_key, amount) VALUES ($1,$2,$3)`
				if kind == "agreement" {
					id = mkAgreement(t, h, pid, 30, "monthly", start.Format(dateLayout))
				} else {
					id = mkRecurring(t, h, pid, 30, start.Format(dateLayout))
					mark = `UPDATE recurring_charges SET paid_fixed=jsonb_build_object($2::text,$3::numeric) WHERE id=$1`
				}
				if tc.now != nil {
					if _, err := h.Pool.Exec(t.Context(), mark, id, key, *tc.now); err != nil {
						t.Fatal(err)
					}
				}
				stale := models.FlatRatePeriod{ID: id, PersonID: pid, Amount: 30, Period: "monthly", StartDate: start, PaidFixed: map[string]float64{key: 5}}
				if err := h.backfillAccrualPayments(t.Context(), pid, kind, id, stale, h.now()); err != nil {
					t.Fatal(err)
				}
				if r := prepaidPayments(t, h, kind, id); r.amount != tc.want {
					t.Errorf("booked %+v, want %.2f", r, tc.want)
				}
			})
		}
	}
}
