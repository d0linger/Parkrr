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
	"github.com/jackc/pgx/v5/pgconn"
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

// readTaxYear returns what the page received, with the open periods by their lockKey.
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
		open[lockKey(p.Kind, p.RefID, p.Period)] = p
	}
	return rep.Total, open
}

// changeTaxYear closes or opens the test year and returns the status and the answer.
func changeTaxYear(handler http.HandlerFunc) (int, string) {
	req := httptest.NewRequest(http.MethodPost, "/api/tax/years/lock", nil)
	req.SetPathValue("year", strconv.Itoa(prepaidTestYear))
	rec := httptest.NewRecorder()
	handler(rec, req)
	return rec.Code, rec.Body.String()
}

// prepaidMarkChange is a request that takes a mark away or replaces it.
type prepaidMarkChange struct {
	what    string
	handler http.HandlerFunc
	id      int64
	body    map[string]any
}

// prepaidMarkChanges returns every request that can end the mark of the given period.
func prepaidMarkChanges(h *Handler, kind string, id, pid int64, period string) []prepaidMarkChange {
	one, all, remove := h.SetAgreementPeriodPaid, h.SetAgreementPaid, h.DeleteAgreement
	if kind == "recurring" {
		one, all, remove = h.SetRecurringChargePeriodPaid, h.SetRecurringChargePaid, h.DeleteRecurringCharge
	}
	return []prepaidMarkChange{
		{"cleared", one, id, map[string]any{"period_key": period, "paid": false}},
		{"replaced by a part", one, id, map[string]any{"period_key": period, "paid": true, "amount": 10}},
		{"cleared with all others", all, id, map[string]any{"paid": false}},
		{"deleted with its position", remove, id, nil},
		{"deleted with its person", h.DeletePerson, pid, nil},
	}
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
		if !listed || p.Running == over || p.MarkedOn.Format(dateLayout) != wantDay || p.Person != "Pay Integration" {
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

// Which periods are over goes by the end of the reading: one that ended meanwhile is.
func TestTaxYearLooksAtTheClockAfterItsReads(t *testing.T) {
	h := testHandler(t)
	var day atomic.Int64 // of December; the request reads it while the test moves it on
	h.Now = func() time.Time { return prepaidTestDay(time.December, int(day.Load()))() }
	day.Store(31)
	id, december := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout)), strconv.Itoa(prepaidTestYear)+"-12"
	setPeriodPaid(t, h, "agreement", id, december, true)
	rec := httptest.NewRecorder()
	waitForLock(t, h, func(tx pgx.Tx) error {
		_, err := tx.Exec(t.Context(), `LOCK TABLE flat_rate_period_payments`)
		return err
	}, func() int {
		h.TaxYear(rec, taxYearRequest(prepaidTestYear))
		return rec.Code
	}, func(pgx.Tx) { day.Store(32) })
	_, open := readTaxYear(t, rec)
	if p, listed := open[lockKey("agreement", id, december)]; !listed || p.Running {
		t.Errorf("%+v (listed=%v), want a period that is over", p, listed)
	}
}

// If the open periods cannot be read, the page still gets the figures and learns that the
// list is missing. The year cannot be closed then.
func TestTaxYearShowsItsFiguresWithoutTheList(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	h.Now = prepaidTestDay(time.December, 10)
	pid, december := createIntegrationPerson(t, h), strconv.Itoa(prepaidTestYear)+"-12"
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO payments (person_id, amount, paid_on, method) VALUES ($1,30,$2,'bar')`, pid, h.now()); err != nil {
		t.Fatal(err)
	}
	id := mkAgreement(t, h, pid, 45, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", id, december, true)
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO audit_log (action, entity, entity_id, summary, changes)
		VALUES ('update','flatrate',$1,'Pauschale', jsonb_build_object('period', jsonb_build_object('new',$2::text),
		        'paid', jsonb_build_object('new',true), 'marked_on', jsonb_build_object('new','no day')))`, id, december); err != nil {
		t.Fatal(err)
	}
	// It is the list that fails, and for this mark's day.
	var pgErr *pgconn.PgError
	if _, err := h.openPrepaidPeriods(t.Context(), h.Pool, prepaidTestYear); !errors.As(err, &pgErr) || pgErr.Code != "22007" || !strings.Contains(pgErr.Message, "no day") {
		t.Fatalf("reading the list: %v, want the invalid day of the mark", err)
	}
	rec := httptest.NewRecorder()
	h.TaxYear(rec, taxYearRequest(prepaidTestYear))
	var rep map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &rep); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("%d %v %s", rec.Code, err, rec.Body.String())
	}
	if list, sent := rep["prepaid_open"]; !sent || list != nil || rep["total_by_date"] != 30.0 || rep["write_enabled"] != true {
		t.Errorf("want the figures and null for the list: %s", rec.Body.String())
	}
	reopenAfterTest(t, h)
	if code, out := changeTaxYear(h.LockTaxYear); code != http.StatusInternalServerError || taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("closing without knowing: %d %s, want 500 and an open year", code, out)
	}
}

// A closed year must not lack a payment that is known: while one is still to be booked,
// whether its period runs or is over, the year stays open. Closing books nothing itself: the
// accounting role may close a year but not post payments.
func TestATaxYearClosesOnlyWithItsPrepaidPeriodsBooked(t *testing.T) {
	h := testHandler(t)
	h.TaxWritesEnabled = true
	november, december := strconv.Itoa(prepaidTestYear)+"-11", strconv.Itoa(prepaidTestYear)+"-12"
	h.Now = prepaidTestDay(time.November, 20)
	over := mkRecurring(t, h, createIntegrationPerson(t, h), 30, prepaidTestDay(time.November, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "recurring", over, november, true)
	h.Now = prepaidTestDay(time.December, 10)
	running := mkAgreement(t, h, createIntegrationPerson(t, h), 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", running, december, true)
	reopenAfterTest(t, h)
	refused := func(what, reason string, booked int) {
		t.Helper()
		code, out := changeTaxYear(h.LockTaxYear)
		if code != http.StatusConflict || !strings.Contains(out, reason) || taxYearClosed(t, h, prepaidTestYear) {
			t.Errorf("%s: %d %s, want 409 with %q", what, code, out, reason)
		}
		if n := prepaidPayments(t, h, "recurring", over).n + prepaidPayments(t, h, "agreement", running).n; n != booked {
			t.Errorf("%s: %d payments, want %d as before", what, n, booked)
		}
	}
	const one, two = "Eine im Voraus bezahlte Periode ist noch nicht gebucht", "2 im Voraus bezahlte Perioden sind noch nicht gebucht"
	refused("one over, one running", two, 0)
	bookPrepaid(t, h)
	refused("one running", one, 1)
	h.Now = prepaidTestDay(time.December, 32)
	refused("one over", one, 1)
	bookPrepaid(t, h)
	for _, what := range []string{"with everything booked", "closed already"} {
		if code, out := changeTaxYear(h.LockTaxYear); code != http.StatusOK || !taxYearClosed(t, h, prepaidTestYear) {
			t.Errorf("%s: %d %s, want a closed year", what, code, out)
		}
	}
}

// The hourly run waits for whoever holds the person, and looks at the clock only then: a
// period that ends during the wait is booked at once.
func TestPrepaidRunLooksAtTheClockAfterTheWait(t *testing.T) {
	h := testHandler(t)
	var day atomic.Int64 // of December; the run reads it while the test moves it on
	h.Now = func() time.Time { return prepaidTestDay(time.December, int(day.Load()))() }
	day.Store(10)
	pid := createIntegrationPerson(t, h)
	id := mkAgreement(t, h, pid, 30, "monthly", prepaidTestDay(time.December, 1)().Format(dateLayout))
	setPeriodPaid(t, h, "agreement", id, strconv.Itoa(prepaidTestYear)+"-12", true)
	day.Store(31)
	waitForPersonLock(t, h, pid, func() int {
		if _, _, err := h.BookPrepaidPeriods(t.Context()); err != nil {
			t.Error(err)
		}
		return 0
	}, func(pgx.Tx) { day.Store(32) })
	if r := prepaidPayments(t, h, "agreement", id); r.n != 1 || r.paidOn != prepaidTestDay(time.December, 10)().Format(dateLayout) {
		t.Errorf("%+v, want one payment on the day of the mark", r)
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

// A year that an older version closed without a payment gets it from the mark, which cannot
// be set again there: it stays, whether its period still runs or is over. Once the period is
// over, it stays in an open year as well until the hourly run has booked it, and a booked
// period is protected anyway. Only while the period runs and the year is open can the mark go.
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
				changes := prepaidMarkChanges(h, kind, id, pid, december)
				clearing := changes[0]
				again := prepaidMarkChange{"marked again", clearing.handler, id, map[string]any{"period_key": december, "paid": true}}
				stays := func(year string, changes ...prepaidMarkChange) {
					before := periodHistorySnapshot(t, h, kind, id, pid)
					for _, tc := range changes {
						if rec := periodHistoryRequest(t, tc.handler, tc.id, tc.body); rec.Code != http.StatusConflict {
							t.Errorf("%s in the %s year: %d %s, want 409", tc.what, year, rec.Code, rec.Body.String())
						}
						if after := periodHistorySnapshot(t, h, kind, id, pid); after != before {
							t.Fatalf("%s in the %s year: a refused request changed something:\n%s\n%s", tc.what, year, before, after)
						}
					}
				}
				if day > 31 {
					stays("open", append(changes, again)...)
				}
				if _, err := h.Pool.Exec(t.Context(), `INSERT INTO tax_year_locks(year) VALUES($1)`, prepaidTestYear); err != nil {
					t.Fatal(err)
				}
				stays("closed", append(changes, again)...)
				if day > 31 { // the other periods of the position are free: January belongs to the open year
					january := strconv.Itoa(prepaidTestYear+1) + "-01"
					setPeriodPaid(t, h, kind, id, january, true)
					setPeriodPaid(t, h, kind, id, january, false)
				}
				// Neither closing it again nor opening it books anything. That is for the hourly run.
				if code, out := changeTaxYear(h.LockTaxYear); code != http.StatusOK {
					t.Errorf("closing the closed year again: %d %s, want 200", code, out)
				}
				if code, out := changeTaxYear(h.UnlockTaxYear); code != http.StatusOK || taxYearClosed(t, h, prepaidTestYear) {
					t.Fatalf("opening: %d %s, want an open year", code, out)
				}
				if r := prepaidPayments(t, h, kind, id); r.n != 0 {
					t.Errorf("booked without the hourly run: %+v", r)
				}
				if day > 31 {
					stays("opened", append(changes, again)...)
					bookPrepaid(t, h)
					if r := prepaidPayments(t, h, kind, id); r.n != 1 {
						t.Errorf("payments after the hourly run: %+v, want one", r)
					}
					stays("booked", changes...)
				} else if rec := periodHistoryRequest(t, clearing.handler, id, clearing.body); rec.Code != http.StatusOK {
					t.Errorf("clearing in the open year: %d %s, want 200", rec.Code, rec.Body.String())
				}
				if open := prepaidOpenOnPage(t, h, prepaidTestYear); len(open) != 0 {
					t.Errorf("still open: %v", open)
				}
			})
		}
	}
}

// While the period runs and the year is open, the mark can go in every way. Only a Pauschale
// is never deleted once a period of it was marked. If the period ends while the request waits
// for the person, it is over: the clock counts then, not on arrival.
func TestMarkOfARunningPeriodCanGo(t *testing.T) {
	h := testHandler(t)
	var day atomic.Int64 // of December; the request reads it while the test moves it on
	h.Now = func() time.Time { return prepaidTestDay(time.December, int(day.Load()))() }
	december := strconv.Itoa(prepaidTestYear) + "-12"
	for _, kind := range []string{"agreement", "recurring"} {
		for i := range prepaidMarkChanges(h, kind, 0, 0, december) {
			for _, ends := range []bool{false, true} {
				day.Store(10)
				pid := createIntegrationPerson(t, h)
				id := mkPeriodic(t, h, kind, pid, 30, prepaidTestDay(time.December, 1)().Format(dateLayout))
				setPeriodPaid(t, h, kind, id, december, true)
				day.Store(31)
				change := prepaidMarkChanges(h, kind, id, pid, december)[i]
				want := http.StatusOK
				if ends || kind == "agreement" && change.what == "deleted with its position" {
					want = http.StatusConflict
				}
				got := waitForPersonLock(t, h, pid, func() int { return periodHistoryRequest(t, change.handler, change.id, change.body).Code }, func(pgx.Tx) {
					if ends {
						day.Store(32)
					}
				})
				_, listed := prepaidOpenOnPage(t, h, prepaidTestYear)[lockKey(kind, id, december)]
				if got != want || listed != (want != http.StatusOK) {
					t.Errorf("%s %s, period ends=%v: %d, listed=%v; want %d", kind, change.what, ends, got, listed, want)
				}
			}
		}
	}
}

// A mark that is just being saved keeps the person as well, here in a year that an older
// version closes right after it.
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

// The other way round: closing a year waits for a mark that is just being saved or cleared,
// and then goes by the marks as they are.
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
		code, _ := changeTaxYear(h.LockTaxYear)
		return code
	}, func(tx pgx.Tx) { markAgreementTx(t, tx, id, december, h.now()) })
	if got != http.StatusConflict || taxYearClosed(t, h, prepaidTestYear) {
		t.Errorf("closing: %d, closed=%v; want 409 because of the new mark", got, taxYearClosed(t, h, prepaidTestYear))
	}
	got = waitForLock(t, h, func(tx pgx.Tx) error {
		return deletePeriodPaymentTx(t.Context(), tx, h.now(), "agreement", id, december)
	}, func() int {
		code, _ := changeTaxYear(h.LockTaxYear)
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
