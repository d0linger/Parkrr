//go:build integration

package handlers

import (
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

// assertBalance checks every place that shows a person's balance: they must agree.
func assertBalance(t *testing.T, h *Handler, pid int64, when string, want float64) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	all, err := h.outstandingByPerson(req, 0)
	if err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]float64{"person page": personStatsT(t, h, pid).Balance, "persons list": all[pid]} {
		if math.Abs(got-want) > 0.005 {
			t.Errorf("%s: %s balance = %.2f, want %.2f", when, name, got, want)
		}
	}
}

// runningCost is what an agreement or a vehicle accrued since the first of the
// current month.
func runningCost(h *Handler, monthly float64) float64 {
	p := models.FlatRatePeriod{Amount: monthly, Period: "monthly", StartDate: firstOfMonthMonthsAgo(0)}
	return round2(p.AccruedAsOf(h.now()))
}

// Months invoiced as the vehicle's own rent stay owed when a Pauschale starts after
// them; months never invoiced stay free (decision of 25.12.2026).
func TestInvoicedRentStaysOwedBeforePauschale(t *testing.T) {
	h := testHandler(t)
	thisMonth := firstOfMonthMonthsAgo(0).Format(dateLayout)
	for _, bound := range []bool{true, false} {
		pid, vid := invoicedVehicleFixture(t, h)
		assertBalance(t, h, pid, "before the Pauschale", 180+runningCost(h, 60))
		body := map[string]any{"amount": 200, "period": "monthly", "start_date": thisMonth}
		if bound {
			body["vehicle_ids"] = []int64{vid}
		}
		if w := saveAgreementRaw(h, 0, pid, body); w.Code >= 300 {
			t.Fatalf("create: %d %s", w.Code, w.Body.String())
		}
		owed := runningCost(h, 200)
		assertBalance(t, h, pid, "with the Pauschale", 180+owed)

		// Charts and totals show the same rent as the balance.
		s := personStatsT(t, h, pid)
		years := 0.0
		for _, y := range s.Years {
			years += y.Cost
		}
		if math.Abs(years-s.TotalAccrued) > 0.005 || math.Abs(s.TotalAccrued-(180+owed)) > 0.005 {
			t.Errorf("years = %.2f, accrued = %.2f, want %.2f", years, s.TotalAccrued, 180+owed)
		}

		// Paying the invoice settles exactly it and leaves no credit.
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO payments (person_id, amount, method, note) VALUES ($1,180,'bar','')`, pid); err != nil {
			t.Fatal(err)
		}
		assertBalance(t, h, pid, "after paying the invoice", owed)
	}
}

func TestUninvoicedRentStaysFreeBeforePauschale(t *testing.T) {
	h := testHandler(t)
	pid, vid := invoicedVehicleFixture(t, h)
	// One more month before the invoiced ones, never invoiced.
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET start_date=$2 WHERE id=$1`, vid, firstOfMonthMonthsAgo(4).Format(dateLayout)); err != nil {
		t.Fatal(err)
	}
	if w := saveAgreementRaw(h, 0, pid, map[string]any{"amount": 200, "period": "monthly", "vehicle_ids": []int64{vid},
		"start_date": firstOfMonthMonthsAgo(0).Format(dateLayout)}); w.Code >= 300 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	assertBalance(t, h, pid, "one month never invoiced", 180+runningCost(h, 200))

	// Nothing new to invoice: neither the free month nor the invoiced ones again.
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	req.SetPathValue("id", strconv.FormatInt(pid, 10))
	if lines, err := h.invoiceLines(req, pid); err != nil || len(lines) != 0 {
		t.Errorf("invoice lines = %+v (%v), want none", lines, err)
	}

	if _, err := h.Pool.Exec(t.Context(), `UPDATE invoices SET canceled=true WHERE person_id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	assertBalance(t, h, pid, "invoice canceled", runningCost(h, 200))
}

// The dashboard forecast builds its own sources; its "actual" must match the rent
// the rest of the app reports.
func TestForecastCountsInvoicedRentBeforePauschale(t *testing.T) {
	h := testHandler(t)
	actual := func() (sum float64) {
		data, err := loadDashboardForecastData(t.Context(), h.Pool)
		if err != nil {
			t.Fatal(err)
		}
		now := h.now()
		sources, _ := buildForecastSources(data, now)
		for _, p := range sources.Actual {
			sum += p.CostInRange(time.Time{}, models.DayAfter(now))
		}
		return sum
	}
	before := actual()
	pid, vid := invoicedVehicleFixture(t, h)
	if w := saveAgreementRaw(h, 0, pid, map[string]any{"amount": 200, "period": "monthly", "vehicle_ids": []int64{vid},
		"start_date": firstOfMonthMonthsAgo(0).Format(dateLayout)}); w.Code >= 300 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if got, want := actual()-before, 180+runningCost(h, 200); math.Abs(got-want) > 0.01 {
		t.Errorf("forecast actual grew by %.2f, want %.2f", got, want)
	}
}
