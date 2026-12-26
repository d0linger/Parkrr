//go:build integration

package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// A year of its own, so that no mark of another test counts in it.
const prepaidTestYear = 2087

func prepaidTestDay(month time.Month, day int) func() time.Time {
	return func() time.Time { return time.Date(prepaidTestYear, month, day, 12, 0, 0, 0, time.UTC) }
}

func mkPeriodic(t *testing.T, h *Handler, kind string, pid int64, amount float64, start string) int64 {
	t.Helper()
	if kind == "recurring" {
		return mkRecurring(t, h, pid, amount, start)
	}
	return mkAgreement(t, h, pid, amount, "monthly", start)
}

func taxYearRequest(year int) *http.Request {
	return httptest.NewRequest(http.MethodGet, "/api/reports/tax-year?year="+strconv.Itoa(year), nil)
}

func prepaidOpenOnPage(t *testing.T, h *Handler, year int) map[string]openPrepaidPeriod {
	t.Helper()
	rec := httptest.NewRecorder()
	h.TaxYear(rec, taxYearRequest(year))
	_, open := readTaxYear(t, rec)
	return open
}

// readTaxYear returns what the page received, with the open periods by their lockKey. Their
// own key says the day and the amount, too.
func readTaxYear(t *testing.T, rec *httptest.ResponseRecorder) (received float64, open map[string]openPrepaidPeriod) {
	t.Helper()
	var rep struct {
		Total float64             `json:"total_by_date"`
		Open  []openPrepaidPeriod `json:"prepaid_open"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rep); rec.Code != http.StatusOK || err != nil {
		t.Fatalf("tax year: %d %v %s", rec.Code, err, rec.Body.String())
	}
	if rep.Open == nil {
		t.Fatal("prepaid_open must be a list, also when nothing is open")
	}
	open = map[string]openPrepaidPeriod{}
	for _, p := range rep.Open {
		// Only in this form does the page know a calendar day (fmtDate).
		if day := `"marked_on":"` + p.MarkedOn.Format(dateLayout) + `T00:00:00Z"`; !strings.Contains(rec.Body.String(), day) {
			t.Errorf("no %s in %s", day, rec.Body.String())
		}
		open[strings.Join(strings.Split(p.Key, ":")[:3], ":")] = p
	}
	return rep.Total, open
}

type taxYearChange struct {
	Error      string `json:"error"`
	Booked     int    `json:"booked"`
	Incomplete bool   `json:"incomplete"`
}

func changeTaxYear(t *testing.T, handler http.HandlerFunc, year int, body any) (int, taxYearChange) {
	t.Helper()
	req := taxJSONRequest(t, http.MethodPost, "/api/tax/years/lock", body)
	if body == nil {
		req = httptest.NewRequest(http.MethodPost, "/api/tax/years/lock", nil)
	}
	req.SetPathValue("year", strconv.Itoa(year))
	rec := httptest.NewRecorder()
	handler(rec, req)
	var out taxYearChange
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("answer: %v %s", err, rec.Body.String())
	}
	return rec.Code, out
}

func reopenAfterTest(t *testing.T, h *Handler) {
	t.Helper()
	t.Cleanup(func() {
		if _, err := h.Pool.Exec(context.Background(), `DELETE FROM tax_year_locks WHERE year=$1`, prepaidTestYear); err != nil {
			t.Errorf("cleanup year lock: %v", err)
		}
	})
}

func taxYearClosed(t *testing.T, h *Handler, year int) bool {
	t.Helper()
	closed, err := taxYearLockStatus(t.Context(), h.Pool, year)
	if err != nil {
		t.Fatal(err)
	}
	return closed
}

// The tax year lists exactly the payments the hourly run will still book into it, with
// the amount and the day they get then.
func TestTaxYearListsWhatThePrepaidRunWillBook(t *testing.T) {
	h := testHandler(t)
	day := func(month time.Month) string { return prepaidTestDay(month, 1)().Format(dateLayout) }
	type ref struct {
		kind string
		id   int64
	}
	person := func() int64 { return createIntegrationPerson(t, h) }
	november, december := strconv.Itoa(prepaidTestYear)+"-11", strconv.Itoa(prepaidTestYear)+"-12"
	want := map[string]ref{}
	for _, kind := range []string{"agreement", "recurring"} {
		// Marked in November and over since; marked in December, which still runs.
		h.Now = prepaidTestDay(time.November, 20)
		over := mkPeriodic(t, h, kind, person(), 30, day(time.November))
		setPeriodPaid(t, h, kind, over, november, true)
		want[lockKey(kind, over, november)] = ref{kind, over}
		h.Now = prepaidTestDay(time.December, 10)
		running := mkPeriodic(t, h, kind, person(), 45, day(time.December))
		setPeriodPaid(t, h, kind, running, december, true)
		want[lockKey(kind, running, december)] = ref{kind, running}
		// Not among them: set back to open, a part of the period, marked only when it was
		// over, and nobody's mark. The payments are gone, as in data from before they were
		// booked, so that nothing but the marks can tell.
		forget := func(id int64) {
			t.Helper()
			if ct, err := h.Pool.Exec(t.Context(), `DELETE FROM payments WHERE settles_kind=$1 AND settles_ref=$2`, kind, id); err != nil || ct.RowsAffected() != 1 {
				t.Fatalf("payment of %s %d: %v %v", kind, id, ct, err)
			}
		}
		undone := mkPeriodic(t, h, kind, person(), 60, day(time.December))
		setPeriodPaid(t, h, kind, undone, december, true)
		setPeriodPaid(t, h, kind, undone, december, false)
		partial, handler := mkPeriodic(t, h, kind, person(), 60, day(time.December)), h.SetAgreementPeriodPaid
		if kind == "recurring" {
			handler = h.SetRecurringChargePeriodPaid
		}
		if w := periodHistoryRequest(t, handler, partial, map[string]any{"period_key": december, "paid": true, "amount": 10}); w.Code != http.StatusOK {
			t.Fatalf("partial: %d %s", w.Code, w.Body.String())
		}
		forget(partial)
		if kind == "recurring" { // with an old mark for all of it next to the part
			if _, err := h.Pool.Exec(t.Context(), `UPDATE recurring_charges SET paid_periods=array_append(paid_periods,$2) WHERE id=$1`, partial, december); err != nil {
				t.Fatal(err)
			}
		}
		late := mkPeriodic(t, h, kind, person(), 60, day(time.November))
		setPeriodPaid(t, h, kind, late, november, true)
		forget(late)
		inherited := mkPeriodic(t, h, kind, person(), 60, day(time.December))
		flag := `INSERT INTO flat_rate_period_payments (period_id, period_key) VALUES ($1,$2)`
		if kind == "recurring" {
			flag = `UPDATE recurring_charges SET paid_periods=ARRAY[$2] WHERE id=$1`
		}
		if _, err := h.Pool.Exec(t.Context(), flag, inherited, december); err != nil {
			t.Fatal(err)
		}
	}
	yearly := mkAgreement(t, h, person(), 365, "yearly", strconv.Itoa(prepaidTestYear)+"-01-01")
	setPeriodPaid(t, h, "agreement", yearly, strconv.Itoa(prepaidTestYear), true)
	want[lockKey("agreement", yearly, strconv.Itoa(prepaidTestYear))] = ref{"agreement", yearly}

	open := prepaidOpenOnPage(t, h, prepaidTestYear)
	if len(open) != len(want) {
		t.Fatalf("open = %+v, want %v", open, want)
	}
	for key := range want {
		p, listed := open[key]
		over := p.Period == november
		wantDay := prepaidTestDay(time.December, 10)().Format(dateLayout)
		if over {
			wantDay = prepaidTestDay(time.November, 20)().Format(dateLayout)
		}
		if !listed || p.Running == over || p.MarkedOn.Format(dateLayout) != wantDay || p.Person != "Pay Integration" || p.PersonID == 0 {
			t.Errorf("%s: %+v (listed=%v)", key, p, listed)
		}
	}
	if other := prepaidOpenOnPage(t, h, prepaidTestYear-1); len(other) != 0 {
		t.Errorf("the year before lists %+v", other)
	}

	h.Now = prepaidTestDay(time.December, 32)
	bookPrepaid(t, h)
	for key, p := range open {
		r := prepaidPayments(t, h, want[key].kind, want[key].id)
		if r.n != 1 || math.Abs(r.amount-p.Amount) > 0.005 || r.paidOn != p.MarkedOn.Format(dateLayout) {
			t.Errorf("%s: booked %+v, listed %+v", key, r, p)
		}
	}
	if left := prepaidOpenOnPage(t, h, prepaidTestYear); len(left) != 0 {
		t.Errorf("still listed: %+v", left)
	}
}

// The page reads the figures first, then the list. A payment booked in between is still in
// one of them.
func TestTaxYearReadsFiguresAndOpenPeriodsTogether(t *testing.T) {
	h := testHandler(t)
	h.Now = prepaidTestDay(time.November, 20)
	pid, november := createIntegrationPerson(t, h), strconv.Itoa(prepaidTestYear)+"-11"
	id := mkAgreement(t, h, pid, 30, "monthly", prepaidTestDay(time.November, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", id, november, true)
	h.Now = prepaidTestDay(time.December, 10)
	key := lockKey("agreement", id, november)
	h.TaxWritesEnabled = true
	rec := httptest.NewRecorder()
	h.TaxYear(rec, taxYearRequest(prepaidTestYear))
	if !strings.Contains(rec.Body.String(), `"write_enabled":true`) {
		t.Error("the page must learn that it may close the year")
	}
	before, open := readTaxYear(t, rec)
	if _, listed := open[key]; !listed {
		t.Fatalf("not listed before it is booked: %+v", open)
	}
	rec = httptest.NewRecorder()
	waitForLock(t, h, func(tx pgx.Tx) error {
		_, err := tx.Exec(t.Context(), `LOCK TABLE flat_rate_period_payments`)
		return err
	}, func() int {
		h.TaxYear(rec, taxYearRequest(prepaidTestYear))
		return rec.Code
	}, func(tx pgx.Tx) {
		if ok, err := h.bookPrepaidPeriodTx(t.Context(), tx, prepaidPeriod{personID: pid, refID: id, kind: "agreement", key: november}); err != nil || !ok {
			t.Fatalf("booking: %v %v", ok, err)
		}
	})
	received, open := readTaxYear(t, rec)
	if _, listed := open[key]; listed == (received-before > 1) {
		t.Errorf("listed=%v, received %.2f before and %.2f now: the payment must be in exactly one of them", listed, before, received)
	}
}

// Closing a year asks for the payments that would be missing from it, books what is due
// and is not held up twice. Opening it again books what waited.
func TestClosingATaxYearNamesOpenPrepaidPeriods(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	h.Now = prepaidTestDay(time.November, 20)
	start := prepaidTestDay(time.November, 1)().Format(dateLayout)
	november, december := strconv.Itoa(prepaidTestYear)+"-11", strconv.Itoa(prepaidTestYear)+"-12"
	id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start)
	setPeriodPaid(t, h, "agreement", id, november, true)
	h.Now = prepaidTestDay(time.December, 10)
	setPeriodPaid(t, h, "agreement", id, december, true)
	reopenAfterTest(t, h)
	shown := func(periods ...string) (names []string) {
		open := prepaidOpenOnPage(t, h, prepaidTestYear)
		for _, period := range periods {
			names = append(names, open[lockKey("agreement", id, period)].Key)
		}
		return names
	}

	// Only what still runs can be waved through. What is over keeps the year open until it
	// is booked, named or not.
	both := shown(november, december)
	if err := pgx.BeginFunc(t.Context(), h.Pool, func(tx pgx.Tx) error {
		missing, err := h.unnamedPrepaidPeriods(t.Context(), tx, prepaidTestYear, both)
		if missing != 1 {
			t.Errorf("missing = %d, want 1: November is over and not booked", missing)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// A page from before this rule sends nothing, or an empty object.
	for i, body := range []any{nil, map[string]any{}, map[string]any{"prepaid_open": both[:1]}} {
		code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, body)
		if code != http.StatusConflict || !strings.Contains(out.Error, "ist eine im Voraus bezahlte Periode noch nicht gebucht") || taxYearClosed(t, h, prepaidTestYear) {
			t.Errorf("request %d: %d %q", i, code, out.Error)
		}
	}
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != prepaidTestDay(time.November, 20)().Format(dateLayout) {
		t.Errorf("November was over and must be booked before closing: %+v", r)
	}
	if code, _ := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, []string{"x"}); code != http.StatusBadRequest {
		t.Errorf("wrong body: %d, want 400", code)
	}
	// A name stands for what the page has shown. After a change it has to ask again.
	for _, change := range []struct {
		what string
		do   func()
	}{
		{"another amount", func() {
			if _, err := h.Pool.Exec(t.Context(), `UPDATE flat_rate_periods SET amount=35 WHERE id=$1`, id); err != nil {
				t.Fatal(err)
			}
		}},
		{"marked on another day", func() {
			h.Now = prepaidTestDay(time.December, 11)
			setPeriodPaid(t, h, "agreement", id, december, false)
			setPeriodPaid(t, h, "agreement", id, december, true)
		}},
	} {
		before := shown(december)
		change.do()
		if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, map[string]any{"prepaid_open": before}); code != http.StatusConflict || taxYearClosed(t, h, prepaidTestYear) {
			t.Errorf("%s: %d %q, want 409", change.what, code, out.Error)
		}
	}
	// A name the run has booked meanwhile does no harm.
	named := map[string]any{"prepaid_open": []string{both[0], shown(december)[0]}}
	if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, named); code != http.StatusOK || !taxYearClosed(t, h, prepaidTestYear) {
		t.Fatalf("closing: %d %s", code, out.Error)
	}
	if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil); code != http.StatusOK {
		t.Errorf("closing a closed year again: %d %s", code, out.Error)
	}

	h.Now = prepaidTestDay(time.December, 32)
	if _, skipped := bookPrepaid(t, h); skipped < 1 { // other tests may have left some, too
		t.Errorf("skipped = %d, want at least 1", skipped)
	}
	if p, listed := prepaidOpenOnPage(t, h, prepaidTestYear)[lockKey("agreement", id, december)]; !listed || p.Running {
		t.Errorf("the closed year must show what is missing: %+v", p)
	}
	if code, out := changeTaxYear(t, h.UnlockTaxYear, prepaidTestYear, nil); code != http.StatusOK || out.Booked != 1 || out.Incomplete {
		t.Errorf("opening: %d %+v, want one payment booked and none left out", code, out)
	}
	if r := prepaidPayments(t, h, "agreement", id); r.n != 2 {
		t.Errorf("payments = %+v, want 2", r)
	}
	if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil); code != http.StatusOK || out.Booked != 0 {
		t.Errorf("closing without anything open: %d %+v", code, out)
	}
}

// The year is open also when a payment that waited for it cannot be booked. The answer says
// so, and closing the year again is refused until it is.
func TestOpeningATaxYearSaysWhatItLeavesOut(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	h.Now = prepaidTestDay(time.December, 10)
	start, december := prepaidTestDay(time.December, 1)().Format(dateLayout), strconv.Itoa(prepaidTestYear)+"-12"
	var ids []int64
	for range 2 {
		id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", start)
		setPeriodPaid(t, h, "agreement", id, december, true)
		ids = append(ids, id)
	}
	reopenAfterTest(t, h)
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
		t.Fatal(err)
	}
	h.Now = prepaidTestDay(time.December, 32)
	accept := refusePaymentsFor(t, h, ids[0])
	if code, out := changeTaxYear(t, h.UnlockTaxYear, prepaidTestYear, nil); code != http.StatusOK || !out.Incomplete || out.Booked != 1 || taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("opening: %d %+v, want an open year, one payment booked and the other said to be left out", code, out)
	}
	if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil); code != http.StatusConflict || taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("closing with a payment due: %d %+v, want 409", code, out)
	}
	// Until the next try, only the mark tells of the payment that was left out.
	if rec := periodHistoryRequest(t, h.SetAgreementPeriodPaid, ids[0], map[string]any{"period_key": december, "paid": false}); rec.Code != http.StatusConflict {
		t.Errorf("clearing the mark of the payment left out: %d %s, want 409", rec.Code, rec.Body.String())
	}
	accept()
	if code, out := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil); code != http.StatusOK || out.Booked != 1 {
		t.Errorf("closing: %d %+v, want the payment booked", code, out)
	}
}

// Whether something was left out goes by the end of the request: a period that still runs is
// not, one that ended right after its turn or while the list was read is. If it cannot be
// told, the answer is yes.
func TestOpeningATaxYearCountsWhatIsDueByThen(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	h.Now = prepaidTestDay(time.December, 10)
	id := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", id, strconv.Itoa(prepaidTestYear)+"-12", true)
	reopenAfterTest(t, h)
	for _, ends := range []bool{false, true} {
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
			t.Fatal(err)
		}
		looks := 0
		h.Now = func() time.Time {
			if looks++; ends && looks > 1 {
				return prepaidTestDay(time.December, 32)()
			}
			return prepaidTestDay(time.December, 31)()
		}
		if code, out := changeTaxYear(t, h.UnlockTaxYear, prepaidTestYear, nil); code != http.StatusOK || out.Booked != 0 || out.Incomplete != ends {
			t.Errorf("opening, period ends=%v: %d %+v", ends, code, out)
		}
	}
	var day atomic.Int64 // of December
	h.Now = func() time.Time { return prepaidTestDay(time.December, int(day.Load()))() }
	day.Store(31)
	gone, cancel := context.WithCancel(t.Context())
	if h.prepaidDue(gone, prepaidTestYear) {
		t.Error("nothing is due while the period runs")
	}
	if cancel(); !h.prepaidDue(gone, prepaidTestYear) {
		t.Error("an unreadable list counts as complete")
	}
	due := waitForLock(t, h, func(tx pgx.Tx) error {
		_, err := tx.Exec(t.Context(), `LOCK TABLE flat_rate_period_payments`)
		return err
	}, func() int {
		if h.prepaidDue(t.Context(), prepaidTestYear) {
			return 1
		}
		return 0
	}, func(pgx.Tx) { day.Store(32) })
	if due != 1 {
		t.Error("a period that ended while the list was read counts as running")
	}
}

// The year is open before what it lacked is booked. Whoever gets the person first in between
// cannot clear the mark, and a period that ends during that wait is booked as well.
func TestOpeningATaxYearKeepsTheMarkUntilItIsBooked(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	var day atomic.Int64 // of December; the request reads it while the test moves it on
	h.Now = func() time.Time { return prepaidTestDay(time.December, int(day.Load()))() }
	day.Store(10)
	pid := createIntegrationPerson(t, h)
	december := strconv.Itoa(prepaidTestYear) + "-12"
	id := mkAgreement(t, h, pid, 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", id, december, true)
	reopenAfterTest(t, h)
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
		t.Fatal(err)
	}
	day.Store(31)
	booked := waitForPersonLock(t, h, pid, func() int {
		_, out := changeTaxYear(t, h.UnlockTaxYear, prepaidTestYear, nil)
		return out.Booked
	}, func(tx pgx.Tx) {
		if taxYearClosed(t, h, prepaidTestYear) {
			t.Error("the year should be open while the booking waits")
		}
		day.Store(32)
		var conflict *settlementConflictError
		if err := deletePeriodPaymentTx(t.Context(), tx, h.now(), "agreement", id, december); !errors.As(err, &conflict) {
			t.Errorf("clearing the mark before the booking: %v, want a refusal", err)
		}
	})
	if r := prepaidPayments(t, h, "agreement", id); booked != 1 || r.n != 1 || r.paidOn != prepaidTestDay(time.December, 10)().Format(dateLayout) {
		t.Errorf("booked %d: %+v, want one payment on the day of the mark", booked, r)
	}
}

// A running period marked paid in a closed year would never be booked. It is refused like
// one that is over, also when the year is closed at that very moment.
func TestRunningPeriodIsNotMarkedInAClosedTaxYear(t *testing.T) {
	december := strconv.Itoa(prepaidTestYear) + "-12"
	for _, kind := range []string{"agreement", "recurring"} {
		t.Run(kind, func(t *testing.T) {
			h := testHandler(t)
			h.Now = prepaidTestDay(time.December, 10)
			pid := createIntegrationPerson(t, h)
			id := mkPeriodic(t, h, kind, pid, 30, prepaidTestDay(time.December, 1)().Format(dateLayout))
			handler := h.SetAgreementPeriodPaid
			if kind == "recurring" {
				handler = h.SetRecurringChargePeriodPaid
			}
			mark := func(paid bool) int {
				return periodHistoryRequest(t, handler, id, map[string]any{"period_key": december, "paid": paid}).Code
			}
			before := periodHistorySnapshot(t, h, kind, id, pid)
			reopenAfterTest(t, h)
			if got := waitForLock(t, h, func(tx pgx.Tx) error { return acquireTaxYearAdvisoryLock(t.Context(), tx, prepaidTestYear) },
				func() int { return mark(true) }, func(tx pgx.Tx) {
					if _, err := tx.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
						t.Fatal(err)
					}
				}); got != http.StatusConflict {
				t.Errorf("marked while the year was being closed: %d, want 409", got)
			}
			if got := mark(true); got != http.StatusConflict {
				t.Errorf("marked in a closed year: %d, want 409", got)
			}
			if after := periodHistorySnapshot(t, h, kind, id, pid); after != before {
				t.Errorf("a refused mark changed something:\n%s\n%s", before, after)
			}
			if got := mark(false); got != http.StatusOK {
				t.Errorf("setting back to open: %d, want 200", got)
			}
		})
	}
}

// What a closed year lacks stays as the closing has named it, whether its period still runs
// or is over: such a mark cannot be set again there. Once the period is over, the mark stays
// in an open year as well until it is booked, and a booked period is protected anyway. Only
// while the period runs and the year is open can the mark go.
func TestMarkOfAClosedTaxYearStays(t *testing.T) {
	december := strconv.Itoa(prepaidTestYear) + "-12"
	for _, kind := range []string{"agreement", "recurring"} {
		for _, day := range []int{20, 40} { // of December, so the second one is in January
			t.Run(kind+" "+strconv.Itoa(day), func(t *testing.T) {
				h := testHandler(t)
				h.TaxWritesEnabled = true
				h.Now = prepaidTestDay(time.December, 10)
				pid := createIntegrationPerson(t, h)
				id := mkPeriodic(t, h, kind, pid, 30, prepaidTestDay(time.December, 1)().Format(dateLayout))
				setPeriodPaid(t, h, kind, id, december, true)
				reopenAfterTest(t, h)
				h.Now = prepaidTestDay(time.December, day)
				one, all, remove := h.SetAgreementPeriodPaid, h.SetAgreementPaid, h.DeleteAgreement
				if kind == "recurring" {
					one, all, remove = h.SetRecurringChargePeriodPaid, h.SetRecurringChargePaid, h.DeleteRecurringCharge
				}
				before := periodHistorySnapshot(t, h, kind, id, pid)
				stays := func(year string) {
					for _, tc := range []struct {
						what    string
						handler http.HandlerFunc
						id      int64
						body    map[string]any
					}{
						{"cleared", one, id, map[string]any{"period_key": december, "paid": false}},
						{"marked again", one, id, map[string]any{"period_key": december, "paid": true}},
						{"replaced by a part", one, id, map[string]any{"period_key": december, "paid": true, "amount": 10}},
						{"cleared with all others", all, id, map[string]any{"paid": false}},
						{"deleted with its position", remove, id, nil},
						{"deleted with its person", h.DeletePerson, pid, nil},
					} {
						if rec := periodHistoryRequest(t, tc.handler, tc.id, tc.body); rec.Code != http.StatusConflict {
							t.Errorf("%s in the %s year: %d %s, want 409", tc.what, year, rec.Code, rec.Body.String())
						}
						if after := periodHistorySnapshot(t, h, kind, id, pid); after != before {
							t.Fatalf("%s in the %s year: a refused request changed something:\n%s\n%s", tc.what, year, before, after)
						}
					}
				}
				if day > 31 {
					stays("open")
				}
				if _, err := h.Pool.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
					t.Fatal(err)
				}
				stays("closed")
				if day > 31 { // the other periods of the position are free: January belongs to the open year
					january := strconv.Itoa(prepaidTestYear+1) + "-01"
					setPeriodPaid(t, h, kind, id, january, true)
					setPeriodPaid(t, h, kind, id, january, false)
				}
				booked, clearing, deleting := 0, http.StatusOK, http.StatusOK
				if day > 31 {
					booked, clearing, deleting = 1, http.StatusConflict, http.StatusConflict
				}
				if code, out := changeTaxYear(t, h.UnlockTaxYear, prepaidTestYear, nil); code != http.StatusOK || out.Booked != booked || out.Incomplete {
					t.Fatalf("opening: %d %+v, want %d booked and nothing left out", code, out, booked)
				}
				if rec := periodHistoryRequest(t, one, id, map[string]any{"period_key": december, "paid": false}); rec.Code != clearing {
					t.Errorf("clearing in the open year: %d %s, want %d", rec.Code, rec.Body.String(), clearing)
				}
				if open := prepaidOpenOnPage(t, h, prepaidTestYear); len(open) != 0 {
					t.Errorf("still open: %v", open)
				}
				if rec := periodHistoryRequest(t, h.DeletePerson, pid, nil); rec.Code != deleting {
					t.Errorf("deleting the person in the open year: %d %s, want %d", rec.Code, rec.Body.String(), deleting)
				}
			})
		}
	}
}

// A mark that is just being saved, and a closing right after it, keep the person as well.
func TestDeletingAPersonWaitsForAMark(t *testing.T) {
	h := testHandler(t)
	h.Now = prepaidTestDay(time.December, 10)
	pid := createIntegrationPerson(t, h)
	id := mkAgreement(t, h, pid, 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	if check := runDeleteCheck(t, h.PersonDeleteCheck, pid); !check.Deletable {
		t.Fatalf("without a mark: %+v", check)
	}
	reopenAfterTest(t, h)
	got := waitForPersonLock(t, h, pid, func() int {
		return periodHistoryRequest(t, h.DeletePerson, pid, nil).Code
	}, func(tx pgx.Tx) {
		markAgreementTx(t, tx, id, strconv.Itoa(prepaidTestYear)+"-12", h.now())
		if _, err := tx.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
			t.Fatal(err)
		}
	})
	if got != http.StatusConflict {
		t.Errorf("deleting the person: %d, want 409 because of the new mark", got)
	}
	check := runDeleteCheck(t, h.PersonDeleteCheck, pid)
	if want := "Steuerjahr " + strconv.Itoa(prepaidTestYear); check.Deletable || !strings.Contains(check.Reason, want) {
		t.Errorf("preview: %+v, want a reason with %q", check, want)
	}
	h.Now = prepaidTestDay(time.December, 32)
	if check := runDeleteCheck(t, h.PersonDeleteCheck, pid); check.Deletable || !strings.Contains(check.Reason, "ist vorbei") || !strings.Contains(check.Reason, "Steuerjahr") {
		t.Errorf("preview after the period: %+v, want a reason that says so and names the tax year", check)
	}
}

// markAgreementTx leaves what SetAgreementPeriodPaid leaves for a period that still runs.
func markAgreementTx(t *testing.T, tx pgx.Tx, id int64, key string, day time.Time) {
	t.Helper()
	if _, err := tx.Exec(t.Context(), `INSERT INTO flat_rate_period_payments (period_id, period_key) VALUES ($1,$2)`, id, key); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes)
		VALUES ('update','flatrate',$1,'Pauschale', jsonb_build_object('period', jsonb_build_object('new',$2::text),
		        'paid', jsonb_build_object('new',true), 'marked_on', jsonb_build_object('new',$3::text)))`,
		id, key, day.Format(dateLayout)); err != nil {
		t.Fatal(err)
	}
}

// The other way round: the year is closed only after a mark that is just being saved or
// cleared, and then with the marks as they are.
func TestClosingATaxYearWaitsForAMark(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	h.Now = prepaidTestDay(time.December, 10)
	pid := createIntegrationPerson(t, h)
	december := strconv.Itoa(prepaidTestYear) + "-12"
	id := mkAgreement(t, h, pid, 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	reopenAfterTest(t, h)
	got := waitForLock(t, h, func(tx pgx.Tx) error {
		return acceptPrepaidMarkTx(t.Context(), tx, "agreement", id, december, h.now())
	}, func() int {
		code, _ := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil)
		return code
	}, func(tx pgx.Tx) { markAgreementTx(t, tx, id, december, h.now()) })
	if got != http.StatusConflict || taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("closing: %d, closed=%v; want 409 because of the new mark", got, taxYearClosed(t, h, prepaidTestYear))
	}
	got = waitForLock(t, h, func(tx pgx.Tx) error {
		return deletePeriodPaymentTx(t.Context(), tx, h.now(), "agreement", id, december)
	}, func() int {
		code, _ := changeTaxYear(t, h.LockTaxYear, prepaidTestYear, nil)
		return code
	}, func(tx pgx.Tx) {
		if _, err := tx.Exec(t.Context(), `DELETE FROM flat_rate_period_payments WHERE period_id=$1`, id); err != nil {
			t.Fatal(err)
		}
	})
	if got != http.StatusOK || !taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("closing: %d, closed=%v; want 200 without the cleared mark", got, taxYearClosed(t, h, prepaidTestYear))
	}
}
