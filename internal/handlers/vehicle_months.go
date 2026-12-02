package handlers

import (
	"math"
	"net/http"
	"time"

	"github.com/preining/parkrr/internal/models"
)

// vehicleMonth is one calendar month of a vehicle's own rent, as accrued so far.
type vehicleMonth struct {
	Month       string  `json:"month"`         // YYYY-MM
	From        string  `json:"from"`          // first day counted in this month
	To          string  `json:"to"`            // last day counted in this month
	Days        int     `json:"days"`          // days of the stay in this month (paused days included)
	DaysInMonth int     `json:"days_in_month"` // calendar length of the month
	Cost        float64 `json:"cost"`
	Running     bool    `json:"running"` // the current month: accrued, but not a completed period yet
}

// vehicleRestMonth is the remaining amount of the planning year in one month.
type vehicleRestMonth struct {
	Month string  `json:"month"`
	Cost  float64 `json:"cost"`
}

// vehicleRest is the rest of the current year for one vehicle, computed the same
// way as the dashboard forecast: stored vehicles feed the forecast, reserved ones
// the reservation scenario. Flat-rate-bound and closed vehicles have none.
type vehicleRest struct {
	Kind   string             `json:"kind"`  // "forecast" or "reservation"
	From   string             `json:"from"`  // first forecast day (tomorrow)
	Until  string             `json:"until"` // last forecast day, inclusive
	Total  float64            `json:"total"`
	Months []vehicleRestMonth `json:"months"`
}

type vehicleMonthsResponse struct {
	VehicleID int64          `json:"vehicle_id"`
	AsOf      string         `json:"as_of"`
	FlatRate  bool           `json:"flat_rate"` // billed through a Pauschale; the months are informational
	Accrued   float64        `json:"accrued"`   // equals the vehicle's accrued_cost
	Months    []vehicleMonth `json:"months"`
	Rest      *vehicleRest   `json:"rest"`
}

// VehicleMonths handles GET /api/vehicles/{id}/months: the vehicle's own rent per
// calendar month through today, plus the rest of the year. It uses the vehicle's
// cost function (rate changes and pauses included), so the months add up to the
// vehicle's accrued_cost to the cent, and the rest matches the dashboard forecast.
func (h *Handler) VehicleMonths(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	vehicles, cats, err := h.loadVehiclesWithCategories(r, 0)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	var v *models.Vehicle
	for i := range vehicles {
		if vehicles[i].ID == id {
			v = &vehicles[i]
		}
	}
	if v == nil {
		writeError(w, http.StatusNotFound, "Gefährt nicht gefunden")
		return
	}
	ags, err := h.loadAllAgreements(r.Context(), v.PersonID)
	if err != nil {
		serverError(w, r, "query failed", err)
		return
	}
	now := h.now()
	setFlatRateCoverage(vehicles, ags, now)
	// The rest of the year follows the dashboard forecast's ownership rule, which
	// asks whether an agreement covers the vehicle from its start.
	bound := len(coveringAgreements(ags[v.PersonID], v.ID, v.StartDate)) != 0
	writeJSON(w, http.StatusOK, vehicleMonthsFor(*v, cats[v.CategoryID], now, bound))
}

// vehicleMonthsFor builds the response for one vehicle as of now.
func vehicleMonthsFor(v models.Vehicle, cat models.Category, now time.Time, bound bool) vehicleMonthsResponse {
	until := models.DayAfter(now)
	resp := vehicleMonthsResponse{
		VehicleID: v.ID, AsOf: now.Format(dateLayout), FlatRate: v.FlatRateCovered,
		Accrued: round2(v.AccruedCostAsOf(cat, now)), Months: []vehicleMonth{},
	}
	stayEnd := until
	if v.EndDate != nil && models.DayAfter(*v.EndDate).Before(stayEnd) {
		stayEnd = models.DayAfter(*v.EndDate)
	}
	start := time.Date(v.StartDate.Year(), v.StartDate.Month(), v.StartDate.Day(), 0, 0, 0, 0, time.UTC)
	thisMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	var sum int64
	for m := time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, time.UTC); m.Before(stayEnd); m = m.AddDate(0, 1, 0) {
		next := m.AddDate(0, 1, 0)
		from, to := m, next
		if start.After(from) {
			from = start
		}
		if stayEnd.Before(to) {
			to = stayEnd
		}
		days := int(math.Round(to.Sub(from).Hours() / 24))
		if days <= 0 {
			continue
		}
		cents := int64(math.Round(v.CostInRange(cat, from, to) * 100))
		sum += cents
		resp.Months = append(resp.Months, vehicleMonth{
			Month: m.Format("2006-01"), From: from.Format(dateLayout), To: to.AddDate(0, 0, -1).Format(dateLayout),
			Days: days, DaysInMonth: next.AddDate(0, 0, -1).Day(), Cost: float64(cents) / 100,
			Running: m.Equal(thisMonth) && !to.Before(until),
		})
	}
	// Rounding per month can drift by a cent from the rounded total; the last month
	// absorbs it so the rows always add up to accrued_cost.
	if n := len(resp.Months); n > 0 {
		if diff := int64(math.Round(resp.Accrued*100)) - sum; diff != 0 {
			resp.Months[n-1].Cost = float64(int64(math.Round(resp.Months[n-1].Cost*100))+diff) / 100
		}
	}
	resp.Rest = vehicleRestFor(v, cat, until, bound)
	return resp
}

// vehicleRestFor mirrors buildForecastSources for a single vehicle: only vehicles
// that are neither flat-rate bound nor closed contribute, stored ones to the
// forecast and reserved ones to the reservation scenario, through the end of the
// current year.
func vehicleRestFor(v models.Vehicle, cat models.Category, until time.Time, bound bool) *vehicleRest {
	if bound || v.Archived {
		return nil
	}
	kind := ""
	switch v.Status {
	case models.StatusStored:
		kind = "forecast"
	case models.StatusReserved:
		kind = "reservation"
	default:
		return nil
	}
	yearEnd := time.Date(until.Year(), 12, 31, 0, 0, 0, 0, time.UTC)
	if until.Month() == time.January && until.Day() == 1 {
		yearEnd = time.Date(until.Year()-1, 12, 31, 0, 0, 0, 0, time.UTC)
	}
	to := models.DayAfter(yearEnd)
	if !to.After(until) {
		return nil
	}
	period := v.AsPeriod(cat)
	rest := &vehicleRest{Kind: kind, From: until.Format(dateLayout), Months: []vehicleRestMonth{}}
	last := yearEnd
	if v.EndDate != nil && v.EndDate.Before(last) {
		last = *v.EndDate
	}
	rest.Until = last.Format(dateLayout)
	// The total is the whole remaining range rounded once, exactly as the dashboard
	// forecast rounds it (forecastRangeCents); the months are rounded one by one and the
	// last one absorbs the cent drift, so the rows still add up to the total.
	total := int64(math.Round(period.CostInRange(until, to) * 100))
	var sum int64
	for m := time.Date(until.Year(), until.Month(), 1, 0, 0, 0, 0, time.UTC); m.Before(to); m = m.AddDate(0, 1, 0) {
		from, end := m, m.AddDate(0, 1, 0)
		if until.After(from) {
			from = until
		}
		if to.Before(end) {
			end = to
		}
		cents := int64(math.Round(period.CostInRange(from, end) * 100))
		if cents == 0 {
			continue
		}
		sum += cents
		rest.Months = append(rest.Months, vehicleRestMonth{Month: m.Format("2006-01"), Cost: float64(cents) / 100})
	}
	if total == 0 || len(rest.Months) == 0 {
		return nil
	}
	if diff := total - sum; diff != 0 {
		lastMonth := &rest.Months[len(rest.Months)-1]
		lastMonth.Cost = float64(int64(math.Round(lastMonth.Cost*100))+diff) / 100
	}
	rest.Total = float64(total) / 100
	return rest
}
