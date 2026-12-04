package handlers

import (
	"math"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

func monthsDay(s string) time.Time {
	d, err := time.Parse(dateLayout, s)
	if err != nil {
		panic(err)
	}
	return d
}

func monthsCents(v float64) int64 { return int64(math.Round(v * 100)) }

// The months of a monthly vehicle are its calendar months, prorated by day, and
// they add up to the vehicle's accrued cost; the rest of the year starts tomorrow.
// Hand values: 60 €/month from 15 October, as of 10 December 2026:
// Oct 17/31 = 32.90, Nov 60.00, Dec 10/31 = 19.35, total 112.25; rest 21/31 = 40.65.
func TestVehicleMonthsMonthlyAddUpAndForecastTheRest(t *testing.T) {
	now := time.Date(2026, 12, 10, 15, 0, 0, 0, time.UTC)
	v := models.Vehicle{ID: 7, Rate: 60, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-15"), Status: models.StatusStored}
	got := vehicleMonthsFor(v, models.Category{}, now, false)

	want := []struct {
		month    string
		days     int
		cents    int64
		running  bool
		from, to string
	}{
		{"2026-10", 17, 3290, false, "2026-10-15", "2026-10-31"},
		{"2026-11", 30, 6000, false, "2026-11-01", "2026-11-30"},
		{"2026-12", 10, 1935, true, "2026-12-01", "2026-12-10"},
	}
	if len(got.Months) != len(want) {
		t.Fatalf("months = %+v, want %d rows", got.Months, len(want))
	}
	var sum int64
	for i, w := range want {
		m := got.Months[i]
		if m.Month != w.month || m.Days != w.days || monthsCents(m.Cost) != w.cents || m.Running != w.running || m.From != w.from || m.To != w.to {
			t.Errorf("month %d = %+v, want %+v", i, m, w)
		}
		sum += monthsCents(m.Cost)
	}
	if monthsCents(got.Accrued) != 11225 || sum != monthsCents(got.Accrued) {
		t.Fatalf("accrued %.2f, months sum %d cents, want 112.25 both", got.Accrued, sum)
	}
	if monthsCents(got.Accrued) != monthsCents(v.AccruedCostAsOf(models.Category{}, now)) {
		t.Fatalf("accrued %.2f differs from the vehicle's accrued cost", got.Accrued)
	}
	if got.Rest == nil || got.Rest.Kind != "forecast" || monthsCents(got.Rest.Total) != 4065 ||
		got.Rest.From != "2026-12-11" || got.Rest.Until != "2026-12-31" || len(got.Rest.Months) != 1 {
		t.Fatalf("rest = %+v, want forecast 40.65 from 2026-12-11 to 2026-12-31", got.Rest)
	}
}

// A contract end before the year end ends the rest there; a reservation feeds the
// scenario; collected, archived and flat-rate-bound vehicles have no rest.
func TestVehicleMonthsRestFollowsTheDashboardForecastRules(t *testing.T) {
	now := time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	end := monthsDay("2026-12-19")
	ending := models.Vehicle{ID: 1, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-15"), EndDate: &end, Status: models.StatusStored}
	if r := vehicleMonthsFor(ending, models.Category{}, now, false).Rest; r == nil || r.Until != "2026-12-19" || monthsCents(r.Total) != 2032 {
		t.Fatalf("contract end: rest = %+v, want 70*9/31 = 20.32 until 2026-12-19", r)
	}
	reserved := models.Vehicle{ID: 2, Rate: 45, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-12-18"), Status: models.StatusReserved}
	res := vehicleMonthsFor(reserved, models.Category{}, now, false)
	if len(res.Months) != 0 || res.Accrued != 0 {
		t.Fatalf("future reservation accrued %v over %+v, want nothing yet", res.Accrued, res.Months)
	}
	if res.Rest == nil || res.Rest.Kind != "reservation" || monthsCents(res.Rest.Total) != 2032 {
		t.Fatalf("reservation rest = %+v, want scenario 45*14/31 = 20.32", res.Rest)
	}
	collectedEnd := monthsDay("2026-04-18")
	for name, v := range map[string]models.Vehicle{
		"collected": {ID: 3, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2025-10-01"), EndDate: &collectedEnd, Status: models.StatusCollected},
		"archived":  {ID: 4, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-01"), Status: models.StatusStored, Archived: true},
	} {
		if r := vehicleMonthsFor(v, models.Category{}, now, false).Rest; r != nil {
			t.Errorf("%s: rest = %+v, want none", name, r)
		}
	}
	stored := models.Vehicle{ID: 5, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-01"), Status: models.StatusStored}
	if r := vehicleMonthsFor(stored, models.Category{}, now, true).Rest; r != nil {
		t.Errorf("flat-rate bound: rest = %+v, want none", r)
	}
	// A collected vehicle's months stop at its end date and are all completed.
	c := vehicleMonthsFor(models.Vehicle{ID: 3, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2025-10-01"), EndDate: &collectedEnd, Status: models.StatusCollected}, models.Category{}, now, false)
	if len(c.Months) != 7 || monthsCents(c.Accrued) != 46200 || c.Months[6].To != "2026-04-18" || c.Months[6].Running {
		t.Fatalf("collected months = %+v accrued %.2f, want 7 months, 462.00, last day 2026-04-18", c.Months, c.Accrued)
	}
}

// Yearly prices are prorated per year; the months are rounded cumulatively (each the
// difference of the rounded totals at its bounds), so the rows add up to the accrued total.
func TestVehicleMonthsYearlyRateReconcilesCents(t *testing.T) {
	now := time.Date(2026, 9, 10, 12, 0, 0, 0, time.UTC)
	v := models.Vehicle{ID: 9, Rate: 480, BillingPeriod: models.BillingYearly, StartDate: monthsDay("2025-08-25"), Status: models.StatusStored}
	got := vehicleMonthsFor(v, models.Category{}, now, false)
	var sum int64
	for _, m := range got.Months {
		sum += monthsCents(m.Cost)
	}
	if want := monthsCents(v.AccruedCostAsOf(models.Category{}, now)); sum != want || monthsCents(got.Accrued) != want {
		t.Fatalf("months sum %d, accrued %.2f, want %d cents", sum, got.Accrued, want)
	}
	if got.Months[0].Month != "2025-08" || got.Months[len(got.Months)-1].Month != "2026-09" {
		t.Fatalf("months run %s..%s, want 2025-08..2026-09", got.Months[0].Month, got.Months[len(got.Months)-1].Month)
	}
}

func TestVehicleMonthsLongStayMatchesEachCumulativeBill(t *testing.T) {
	for _, billing := range []string{models.BillingMonthly, models.BillingYearly} {
		t.Run(billing, func(t *testing.T) {
			v := models.Vehicle{BillingPeriod: billing, StartDate: monthsDay("2010-03-17"), Rate: 19.93,
				RateChanges: []models.RateChange{{From: monthsDay("2016-01-01"), Amount: 23.07}},
				Pauses:      []models.Pause{{From: monthsDay("2020-12-17"), Until: monthsDay("2021-01-05")}}}
			got := vehicleMonthsFor(v, models.Category{}, monthsDay("2026-04-04"), false)
			var total int64
			for _, row := range got.Months {
				total += monthsCents(row.Cost)
				if want := monthsCents(v.AccruedCostAsOf(models.Category{}, monthsDay(row.To))); total != want {
					t.Fatalf("%s: cumulative total %d cents, billing %d cents", row.Month, total, want)
				}
			}
		})
	}
}

// A yearly price over several remaining months: rounded month by month the rows give
// 3.29 + 5.10 + 4.93 + 5.10 = 18.42, but the forecast rounds the whole range once to
// 18.41. The rest total follows the forecast and the rows add up to it.
func TestVehicleMonthsYearlyRestMatchesTheForecastToTheCent(t *testing.T) {
	now := time.Date(2026, 9, 10, 12, 0, 0, 0, time.UTC)
	v := models.Vehicle{ID: 11, Rate: 60, BillingPeriod: models.BillingYearly, StartDate: monthsDay("2026-01-01"), Status: models.StatusStored}
	rest := vehicleMonthsFor(v, models.Category{}, now, false).Rest
	if rest == nil {
		t.Fatal("no rest for a stored yearly vehicle")
	}
	until, to := models.DayAfter(now), time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	want := forecastRangeCents([]models.FlatRatePeriod{v.AsPeriod(models.Category{})}, nil, until, to)
	if got := monthsCents(rest.Total); got != want {
		t.Fatalf("rest total %d cents, dashboard forecast %d", got, want)
	}
	var sum int64
	for _, m := range rest.Months {
		sum += monthsCents(m.Cost)
	}
	if sum != want || len(rest.Months) != 4 {
		t.Fatalf("%d rest months sum to %d cents, want 4 months and %d", len(rest.Months), sum, want)
	}
}

// A tiny yearly price: rounded month by month every row would be a cent, more than
// the rounded total, and absorbing the difference in the last month made it negative
// (0.07 €/year: twelve rows of 0.01 against a total of 0.07). No row may go below zero,
// and the rows still add up to their totals.
func TestVehicleMonthsTinyRatesNeverGoNegative(t *testing.T) {
	for _, c := range []struct {
		name  string
		start string
		now   time.Time
	}{
		{"rest of the year", "2026-01-01", time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)},
		{"accrued since years", "2020-01-01", time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)},
	} {
		t.Run(c.name, func(t *testing.T) {
			v := models.Vehicle{ID: 12, Rate: 0.07, BillingPeriod: models.BillingYearly, StartDate: monthsDay(c.start), Status: models.StatusStored}
			got := vehicleMonthsFor(v, models.Category{}, c.now, false)
			var sum int64
			for _, m := range got.Months {
				if m.Cost < 0 {
					t.Fatalf("accrued month %s is %.2f", m.Month, m.Cost)
				}
				sum += monthsCents(m.Cost)
			}
			if want := monthsCents(got.Accrued); sum != want {
				t.Fatalf("accrued months sum to %d cents, accrued %d", sum, want)
			}
			if got.Rest == nil {
				return
			}
			var rest int64
			for _, m := range got.Rest.Months {
				if m.Cost < 0 {
					t.Fatalf("rest month %s is %.2f", m.Month, m.Cost)
				}
				rest += monthsCents(m.Cost)
			}
			if rest != monthsCents(got.Rest.Total) {
				t.Fatalf("rest months sum to %d cents, total %.2f", rest, got.Rest.Total)
			}
		})
	}
}

// The per-vehicle rest is the dashboard forecast split by vehicle: over the same
// vehicles, the stored rests sum to the forecast and the reserved rests to the
// reservation scenario, to the cent.
func TestVehicleMonthsRestSumsToTheDashboardForecast(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	end := monthsDay("2026-12-19")
	collected := monthsDay("2026-04-18")
	vehicles := []models.Vehicle{
		{ID: 1, PersonID: 1, CategoryID: 1, Rate: 95, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-01"), Status: models.StatusStored},
		{ID: 2, PersonID: 2, CategoryID: 1, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-15"), EndDate: &end, Status: models.StatusStored},
		{ID: 3, PersonID: 2, CategoryID: 1, Rate: 60, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-10-15"), Status: models.StatusStored},
		{ID: 4, PersonID: 3, CategoryID: 2, BillingPeriod: models.BillingYearly, StartDate: monthsDay("2025-08-25"), Status: models.StatusStored},
		{ID: 5, PersonID: 4, CategoryID: 1, Rate: 95, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-12-10"), Status: models.StatusReserved},
		{ID: 6, PersonID: 5, CategoryID: 1, Rate: 45, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2026-12-18"), Status: models.StatusReserved},
		{ID: 7, PersonID: 6, CategoryID: 1, Rate: 70, BillingPeriod: models.BillingMonthly, StartDate: monthsDay("2025-10-01"), EndDate: &collected, Status: models.StatusCollected},
	}
	cats := map[int64]models.Category{1: {ID: 1}, 2: {ID: 2, DefaultYearlyCost: 480}}
	sources, _ := buildForecastSources(dashboardForecastData{Vehicles: vehicles, Categories: cats, Agreements: map[int64][]models.FlatRatePeriod{}}, now)
	until, to := models.DayAfter(now), time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	wantStock := forecastRangeCents(sources.Future, nil, until, to)
	wantRes := forecastRangeCents(sources.Reservations, nil, until, to)
	var stock, res int64
	for _, v := range vehicles {
		r := vehicleMonthsFor(v, cats[v.CategoryID], now, false).Rest
		if r == nil {
			continue
		}
		switch r.Kind {
		case "forecast":
			stock += monthsCents(r.Total)
		case "reservation":
			res += monthsCents(r.Total)
		}
	}
	if wantStock == 0 || wantRes == 0 {
		t.Fatalf("fixture produced no forecast (stock %d, reservations %d)", wantStock, wantRes)
	}
	if stock != wantStock || res != wantRes {
		t.Fatalf("per-vehicle rest: stock %d, reservations %d cents; dashboard: %d, %d", stock, res, wantStock, wantRes)
	}
}
