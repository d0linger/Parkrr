package handlers

import (
	"math"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

func TestInvoicedOwnRentOutsidePauschale(t *testing.T) {
	d := func(s string) time.Time {
		v, err := time.Parse(dateLayout, s)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	end := func(s string) *time.Time { v := d(s); return &v }
	month := func(from, until string) models.DayRange { return models.DayRange{From: d(from), Until: d(until)} }
	fall := []models.DayRange{month("2026-09-01", "2026-10-01"), month("2026-10-01", "2026-11-01"), month("2026-11-01", "2026-12-01")}
	for _, tc := range []struct {
		name     string
		invoiced []models.DayRange
		covering []models.FlatRatePeriod
		want     float64
	}{
		{"starts after the invoiced months", fall, []models.FlatRatePeriod{{StartDate: d("2026-12-01")}}, 180},
		{"never invoiced", nil, []models.FlatRatePeriod{{StartDate: d("2026-12-01")}}, 0},
		{"covers the invoiced months", fall, []models.FlatRatePeriod{{StartDate: d("2026-09-01")}}, 0},
		{"starts within an invoiced month", fall, []models.FlatRatePeriod{{StartDate: d("2026-11-16")}}, 150},
		{"covers only the middle month", fall, []models.FlatRatePeriod{{StartDate: d("2026-10-01"), EndDate: end("2026-10-31")}}, 120},
		{"invoiced after the Pauschale ended", fall, []models.FlatRatePeriod{{StartDate: d("2026-01-01"), EndDate: end("2026-09-30")}}, 120},
		{"two Pauschalen with a gap", fall, []models.FlatRatePeriod{
			{StartDate: d("2026-01-01"), EndDate: end("2026-09-30")}, {StartDate: d("2026-11-01")}}, 60},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := models.Vehicle{ID: 1, Rate: 60, BillingPeriod: models.BillingMonthly, StartDate: d("2026-09-01"), InvoicedRent: tc.invoiced}
			got := personRent(nil, []models.Vehicle{v}, nil, time.Time{}, d("2027-01-01"))
			if len(coveringAgreements(tc.covering, v.ID, v.StartDate)) == 0 {
				t.Fatal("fixture must be covered")
			}
			if got != 240 { // without a Pauschale the stay itself counts, invoiced or not
				t.Fatalf("standalone rent = %.2f, want 240", got)
			}
			got = 0
			for _, p := range invoicedOwnRent(&v, models.Category{}, tc.covering) {
				got += p.CostInRange(time.Time{}, d("2027-01-01"))
			}
			if math.Abs(got-tc.want) > 0.005 {
				t.Errorf("own rent = %.2f, want %.2f", got, tc.want)
			}
		})
	}
}
