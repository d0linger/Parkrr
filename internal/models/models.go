// Package models defines the core domain types and cost calculations.
package models

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"time"
)

// BillingPeriod enumerates the supported billing intervals.
const (
	BillingMonthly = "monthly"
	BillingYearly  = "yearly"
)

// Role enumerates user roles, from most to least privileged.
const (
	RoleAdmin  = "admin"  // full access, including user management and the audit log
	RoleEditor = "editor" // everything except user management and the audit log
	RoleReader = "reader" // read-only access
	// RoleAccounting (Ausbau 35): liest alles wie RoleReader, dazu Steuerbereich und Exporte.
	RoleAccounting = "buchhaltung"
	// RoleHall (Ausbau 35): Planer, Übergaben, Fotos, Service, Schlüsselbuch — keine Beträge.
	RoleHall = "hallendienst"
)

// ValidRoles is the set of assignable roles.
var ValidRoles = map[string]bool{
	RoleAdmin: true, RoleEditor: true, RoleReader: true, RoleAccounting: true, RoleHall: true,
}

// VehicleStatus enumerates the lifecycle states of a vehicle.
const (
	StatusReserved  = "reserved"
	StatusStored    = "stored"
	StatusCollected = "collected"
	StatusCancelled = "cancelled"
)

// ValidStatuses is the set of valid vehicle statuses.
var ValidStatuses = map[string]bool{
	StatusReserved: true, StatusStored: true, StatusCollected: true, StatusCancelled: true,
}

// prorate returns amount prorated over [from, to) for the billing period,
// measured against the ACTUAL length of each calendar month/year the interval
// touches. As a result a full calendar month or year bills exactly the
// configured amount; only genuinely partial periods are charged proportionally.
//
// The arithmetic is carried out in integer cents (not float euros): each
// partial period is rounded to a whole cent and the periods are summed as
// integers, so aggregating many months/years never accumulates binary
// floating-point drift. money is stored as exact NUMERIC(12,2) in the database.
func prorate(amount float64, period string, from, to time.Time) float64 {
	cents := toCents(amount)
	var total int64
	walkSubPeriods(period, from, to, func(s, e, pStart, pEnd time.Time) {
		total += fractionCents(cents, days(s, e), days(pStart, pEnd))
	})
	return float64(total) / 100
}

// walkSubPeriods invokes fn for each calendar sub-period (month for monthly,
// year for yearly) that [from, to) intersects, passing the intersected slice
// [s, e) and the full sub-period bounds [pStart, pEnd). It is the single source
// of truth for the calendar walk shared by prorate and FlatRatePeriod.subPeriods,
// so per-period costs always sum to the prorated total.
func walkSubPeriods(period string, from, to time.Time, fn func(s, e, pStart, pEnd time.Time)) {
	if !to.After(from) {
		return
	}
	// emit clips one sub-period [pStart, pEnd) to [from, to) and dispatches the
	// overlap, so the two calendar loops share the intersection logic.
	emit := func(pStart, pEnd time.Time) {
		if s, e := maxTime(from, pStart), minTime(to, pEnd); e.After(s) {
			fn(s, e, pStart, pEnd)
		}
	}
	if period == BillingYearly {
		for y := from.Year(); ; y++ {
			pStart := time.Date(y, 1, 1, 0, 0, 0, 0, time.UTC)
			pEnd := pStart.AddDate(1, 0, 0)
			emit(pStart, pEnd)
			if !pEnd.Before(to) {
				break
			}
		}
		return
	}
	cur := time.Date(from.Year(), from.Month(), 1, 0, 0, 0, 0, time.UTC)
	for cur.Before(to) {
		pEnd := cur.AddDate(0, 1, 0)
		emit(cur, pEnd)
		cur = pEnd
	}
}

func days(a, b time.Time) float64 { return b.Sub(a).Hours() / 24.0 }

// DayAfter returns midnight (UTC) at the start of the day following t's calendar
// day. Accrual windows are half-open [start, DayAfter(today)); snapping the upper
// bound to a whole day makes day counts integral, so the accrued value counts
// today as a full day, does not drift within the day, and never bills into
// tomorrow. It is the single source of truth for "up to and including today".
//
// ZU DEN ZWEI ZONEN IN DIESER DATEI (Hundert 13) — sie sind kein Versehen:
//
//   - WELCHER Kalendertag gemeint ist, entscheidet die GESCHÄFTSZONE. Sie steckt in
//     t: t.Date() liefert Jahr/Monat/Tag in t's eigener Location, und t kommt aus
//     time.Now(), also aus time.Local (in main aus PARKRR_TIMEZONE gesetzt).
//   - WIE dieser Kalendertag dargestellt wird, ist UTC-Mitternacht. Das ist die
//     Trägerform für DATE-Spalten (paid_on, start_date, issued_on …): pgx liest eine
//     DATE als UTC-Mitternacht zurück, und ein Vergleich gegen eine lokal verankerte
//     Zeit wäre um den Zonenversatz daneben.
//
// Beides mit time.Local zu bauen wäre also NICHT die gesuchte "eine Wahrheit",
// sondern ein Fehler. Wer hier etwas ändert: TestDayAfterUsesBusinessCalendarDay
// hält beide Hälften fest.
func DayAfter(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 1)
}

// toCents converts a euro amount to integer cents, rounded to the nearest cent.
func toCents(euros float64) int64 { return int64(math.Round(euros * 100)) }

// fractionCents returns cents * num/den rounded to the nearest whole cent. A
// full period (num == den) returns exactly cents, so a complete month or year
// always bills the configured amount to the cent.
func fractionCents(cents int64, num, den float64) int64 {
	if den <= 0 {
		return 0
	}
	return int64(math.Round(float64(cents) * num / den))
}

// User is an application login account. Admins manage other users.
type User struct {
	ID           int64  `json:"id"`
	Username     string `json:"username"`
	Email        string `json:"email"`
	PasswordHash string `json:"-"`
	IsAdmin      bool   `json:"is_admin"`
	Role         string `json:"role"`
	TOTPSecret   string `json:"-"`
	TOTPEnabled  bool   `json:"totp_enabled"`
	// Disabled sperrt den Zugang, ohne das Konto zu löschen. Löschen würde über
	// ON DELETE SET NULL die Urheberschaft auf Rechnungen, Zahlungen, Stornos und
	// Übergabeprotokollen nullen — Aufzeichnungen, die unverändert bleiben sollen
	// (API-31).
	Disabled bool `json:"disabled"`
	// HasPasskey describes enrollment, not proof for the current session.
	// FactorVerified is loaded from the session and never accepted from a client.
	FactorVerified bool      `json:"-"`
	HasPasskey     bool      `json:"has_passkey"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// Person is a customer who stores one or more vehicles. Flat-rate billing lives
// in flat_rate_periods (Pauschalen); HasFlatRate just flags that one exists.
type Person struct {
	ID        int64     `json:"id"`
	FirstName string    `json:"first_name"`
	LastName  string    `json:"last_name"`
	Email     string    `json:"email"`
	Phone     string    `json:"phone"`
	Address   string    `json:"address"`
	Notes     string    `json:"notes"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	// Anonymized markiert einen nach DSGVO Art. 17 geleerten Stammsatz. Die Zeile
	// bleibt bestehen, weil Rechnungen per FK daran hängen und aufbewahrungs-
	// pflichtig sind; die Oberfläche blendet das Bearbeiten aus, und der Server
	// verweigert jedes Wiederbefüllen.
	Anonymized bool `json:"anonymized"`

	// Derived (not stored): whether the person has any Pauschale.
	HasFlatRate bool `json:"has_flat_rate"`

	// NoDunning nimmt die Person von automatischen Mahnungen aus (Ausbau 20);
	// manuelle Erinnerungen bleiben möglich.
	NoDunning bool `json:"no_dunning"`
}

// FlatRatePeriod is a dated flat-rate agreement ("Pauschale-Eintrag"): one
// agreed amount (monthly or yearly) that covers some or all of a person's
// vehicles for a window, replacing per-vehicle billing for those vehicles while
// it is active. Multiple agreements can exist over time.
type FlatRatePeriod struct {
	ID         int64      `json:"id"`
	PersonID   int64      `json:"person_id"`
	Amount     float64    `json:"amount"`
	Period     string     `json:"period"` // monthly | yearly
	StartDate  time.Time  `json:"start_date"`
	EndDate    *time.Time `json:"end_date"` // nil = open-ended
	Paid       bool       `json:"paid"`     // master flag: whole agreement paid
	Note       string     `json:"note"`
	VehicleIDs []int64    `json:"vehicle_ids"` // empty = all of the person's vehicles
	// PaidPeriods lists the sub-period keys paid in full ("YYYY" for yearly,
	// "YYYY-MM" for monthly) — the whole period is settled (prepaid). A sub-period
	// is fully paid when Paid is set OR its key is in this list.
	PaidPeriods []string `json:"paid_periods"`
	// PaidFixed maps a sub-period key to a fixed partial amount ("Teilbetrag") in
	// euros: only that amount is credited, the rest of the period stays open.
	PaidFixed map[string]float64 `json:"paid_fixed,omitempty"`

	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	// RateChanges und Pauses machen den Satz zeitabhängig (Wertsicherung, Ausbau 29;
	// Ruhezeit). Leer heißt: Amount gilt durchgehend — die Rechnung ist dann centgenau
	// dieselbe wie vor ihrer Einführung (sliceCents).
	RateChanges []RateChange `json:"-"`
	Pauses      []Pause      `json:"-"`

	// Derived (not stored).
	Accrued float64 `json:"accrued"`
	// Settled is true when everything accrued so far is paid (whole periods, fixed
	// partials or the master flag). An ended + settled agreement may archive.
	Settled bool `json:"settled"`
	// PeriodCosts maps each elapsed sub-period key to its accrued cost (euros),
	// so the per-period payment list can show the amount beside each year/month.
	PeriodCosts map[string]float64 `json:"period_costs,omitempty"`
	// InvoicePaidPeriods lists the sub-period keys billed on a fully-paid,
	// non-canceled invoice — settled through the Rechnung, not the per-period flag.
	// The payment-progress bar counts these as paid so an invoiced+paid Pauschale
	// reads "bezahlt", not "0 % bezahlt" (the Pauschale twin of the charge/vehicle
	// invoice status).
	InvoicePaidPeriods []string `json:"invoice_paid_periods,omitempty"`
}

// RateChange: ab From (einschließlich) gilt Amount statt des bisherigen Satzes
// (Wertsicherung, Ausbau 29). Angelegt wird sie nur zum Beginn einer künftigen
// Periode, eine abgeschlossene Periode ändert sie also nie.
type RateChange struct {
	From   time.Time `json:"from"`
	Amount float64   `json:"amount"`
}

// Pause: von From bis einschließlich Until ruht die Berechnung (Ruhezeit). Die
// übrigen Felder braucht nur die Oberfläche; gerechnet wird mit From und Until (bei
// einer noch nicht beendeten Ruhezeit ist Until offen, 9999-12-31).
type Pause struct {
	From     time.Time  `json:"from"`
	Until    time.Time  `json:"until"`
	ID       int64      `json:"id,omitempty"`
	Planned  *time.Time `json:"planned,omitempty"`
	Ended    bool       `json:"ended,omitempty"`
	HoldSpot bool       `json:"hold_spot,omitempty"`
}

// rateAt liefert den Satz, der am Tag t gilt: die jüngste Änderung mit From <= t,
// sonst Amount.
func (a *FlatRatePeriod) rateAt(t time.Time) float64 {
	amount, best := a.Amount, time.Time{}
	for _, rc := range a.RateChanges {
		if !rc.From.After(t) && !rc.From.Before(best) {
			amount, best = rc.Amount, rc.From
		}
	}
	return amount
}

// pausedAt meldet, ob der Tag t in einer Ruhezeit liegt.
func (a *FlatRatePeriod) pausedAt(t time.Time) bool {
	for _, p := range a.Pauses {
		if !t.Before(p.From) && t.Before(DayAfter(p.Until)) {
			return true
		}
	}
	return false
}

// RateAt ist rateAt für Aufrufer außerhalb des Pakets (Anzeige des heute gültigen Satzes).
func (a *FlatRatePeriod) RateAt(t time.Time) float64 { return a.rateAt(t) }

// sliceCents liefert die Kosten (Cent) des Ausschnitts [s, e) der Teilperiode
// [pStart, pEnd). Ohne Preisänderungen und Ruhezeiten ist das genau
// fractionCents(toCents(Amount), …) wie bisher. Sonst wird der Ausschnitt an jeder
// Grenze geteilt und jedes Stück mit seinem eigenen Satz anteilig gerechnet; ein
// Stück in einer Ruhezeit kostet nichts. Alle Rechenwege (Kosten, Perioden, Bezahlt)
// laufen hierüber, damit sie sich weiter centgenau decken.
func (a *FlatRatePeriod) sliceCents(s, e, pStart, pEnd time.Time) int64 {
	if len(a.RateChanges) == 0 && len(a.Pauses) == 0 {
		return fractionCents(toCents(a.Amount), days(s, e), days(pStart, pEnd))
	}
	cuts := []time.Time{s, e}
	add := func(t time.Time) {
		if t.After(s) && t.Before(e) {
			cuts = append(cuts, t)
		}
	}
	for _, rc := range a.RateChanges {
		add(rc.From)
	}
	for _, p := range a.Pauses {
		add(p.From)
		add(DayAfter(p.Until))
	}
	sort.Slice(cuts, func(i, j int) bool { return cuts[i].Before(cuts[j]) })
	var total int64
	for i := 0; i+1 < len(cuts); i++ {
		ps, pe := cuts[i], cuts[i+1]
		if !pe.After(ps) || a.pausedAt(ps) {
			continue
		}
		total += fractionCents(toCents(a.rateAt(ps)), days(ps, pe), days(pStart, pEnd))
	}
	return total
}

// paidKeySet returns the set of sub-period keys explicitly marked paid.
func (a *FlatRatePeriod) paidKeySet() map[string]bool {
	m := make(map[string]bool, len(a.PaidPeriods))
	for _, k := range a.PaidPeriods {
		m[k] = true
	}
	return m
}

// ActiveAt reports whether the agreement's coverage window includes t, i.e.
// StartDate <= t <= EndDate (EndDate is inclusive — "eingelagert bis
// einschließlich", matching window(); nil means open-ended). Only once the day
// after the end date has begun does the agreement no longer cover its vehicles.
func (a *FlatRatePeriod) ActiveAt(t time.Time) bool {
	if t.Before(a.StartDate) {
		return false
	}
	if a.EndDate != nil && !t.Before(DayAfter(*a.EndDate)) {
		return false
	}
	return true
}

// Ended reports whether the agreement's coverage window has closed by asOf
// (EndDate is inclusive: the agreement still covers its end date and has ended
// only from the following day on; an open-ended agreement never ends).
func (a *FlatRatePeriod) Ended(asOf time.Time) bool {
	return a.EndDate != nil && !asOf.Before(DayAfter(*a.EndDate))
}

// SettledAsOf reports whether everything accrued through asOf has been paid — the
// paid amount (whole periods + fixed partials + master flag) covers the accrued
// cost. Used to decide when a finished Pauschale (and its vehicles) may archive.
func (a *FlatRatePeriod) SettledAsOf(asOf time.Time) bool {
	until := DayAfter(asOf)
	return a.PaidCentsInRange(a.StartDate, until) >= toCents(a.CostInRange(a.StartDate, until))
}

// PeriodKey returns the sub-period key that time t falls in for this agreement's
// billing period: "YYYY" for yearly agreements, "YYYY-MM" for monthly ones.
func (a *FlatRatePeriod) PeriodKey(t time.Time) string {
	if a.Period == BillingYearly {
		return fmt.Sprintf("%04d", t.Year())
	}
	return fmt.Sprintf("%04d-%02d", t.Year(), int(t.Month()))
}

// PeriodPaidAt reports whether the sub-period containing t is settled in full —
// either the whole-agreement Paid flag or a whole-period payment for that key. A
// fixed partial payment (PaidFixed) does not count as fully paid.
func (a *FlatRatePeriod) PeriodPaidAt(t time.Time) bool {
	return a.Paid || a.paidKeySet()[a.PeriodKey(t)]
}

// subPeriods invokes fn for each calendar sub-period (month or year, per Period)
// that the agreement's active window intersects within [from, to). It passes the
// intersected slice [s, e), the full sub-period bounds [pStart, pEnd) and the
// sub-period key. Iteration mirrors prorate, so a sub-period's cost is exactly
// fractionCents(toCents(Amount), days(s,e), days(pStart,pEnd)).
func (a *FlatRatePeriod) subPeriods(from, to time.Time, fn func(s, e, pStart, pEnd time.Time, key string)) {
	s, e := a.window(from, to)
	walkSubPeriods(a.Period, s, e, func(ss, ee, pStart, pEnd time.Time) {
		fn(ss, ee, pStart, pEnd, a.PeriodKey(pStart))
	})
}

// PaidCentsInRange returns, in integer cents, the portion of the agreement's
// cost within [from, to) that is marked paid — either by the whole-agreement
// Paid flag or by an explicit per-period payment. When Paid is set this equals
// toCents(CostInRange), so the legacy "fully paid" behavior is preserved.
func (a *FlatRatePeriod) PaidCentsInRange(from, to time.Time) int64 {
	paid := a.paidKeySet()
	var total int64
	a.subPeriods(from, to, func(s, e, pStart, pEnd time.Time, key string) {
		if a.Paid || paid[key] {
			// Whole period paid (prepaid): credit the accrued portion, so a fully
			// paid period always nets to zero.
			total += a.sliceCents(s, e, pStart, pEnd)
		} else if fx, ok := a.PaidFixed[key]; ok {
			// Fixed partial payment: credit the lump once, CAPPED at the period's
			// accrued cost — matching the balance path (periodPaidUnlocked) — so an
			// over-large partial (mis-entry) can't over-settle the period or archive
			// its vehicles prematurely.
			periodCents := a.sliceCents(s, e, pStart, pEnd)
			if fxc := toCents(fx); fxc < periodCents {
				total += fxc
			} else {
				total += periodCents
			}
		}
	})
	return total
}

// ElapsedPeriodKeys returns the sub-period keys from the agreement's start
// through asOf (inclusive), oldest first — the periods that have begun and can
// therefore be marked paid.
func (a *FlatRatePeriod) ElapsedPeriodKeys(asOf time.Time) []string {
	var keys []string
	a.subPeriods(a.StartDate, DayAfter(asOf), func(_, _, _, _ time.Time, key string) {
		keys = append(keys, key)
	})
	return keys
}

// ElapsedPeriodCosts returns the accrued cost (euros) of each elapsed sub-period
// from the agreement's start through asOf, keyed by sub-period key. The values
// sum to the agreement's accrued total.
func (a *FlatRatePeriod) ElapsedPeriodCosts(asOf time.Time) map[string]float64 {
	out := map[string]float64{}
	a.subPeriods(a.StartDate, DayAfter(asOf), func(s, e, pStart, pEnd time.Time, key string) {
		out[key] += float64(a.sliceCents(s, e, pStart, pEnd)) / 100
	})
	return out
}

// OpenPeriod describes one elapsed sub-period of a periodic accrual.
type OpenPeriod struct {
	Key      string    // sub-period key ("YYYY-MM" monthly / "YYYY" yearly)
	Start    time.Time // period start within the agreement window (for line dating)
	Cost     float64   // accrued cost of the period (final once Complete)
	Complete bool      // the period has fully elapsed as of asOf (safe to bill/lock)
}

// ElapsedPeriodsDetailed returns every elapsed sub-period from the agreement's
// start through asOf, oldest first, with its accrued cost and whether it has
// fully elapsed — its calendar end (or the day after the agreement's inclusive
// EndDate, if earlier) is not after asOf. Only a complete period has a final cost and may be locked, so
// the still-running current period is never billed twice as it grows.
func (a *FlatRatePeriod) ElapsedPeriodsDetailed(asOf time.Time) []OpenPeriod {
	var out []OpenPeriod
	a.subPeriods(a.StartDate, DayAfter(asOf), func(s, e, pStart, pEnd time.Time, key string) {
		end := pEnd
		if a.EndDate != nil {
			// EndDate is inclusive (see window): the period's effective end is the
			// start of the day after the end date.
			if endIncl := DayAfter(*a.EndDate); endIncl.Before(end) {
				end = endIncl
			}
		}
		out = append(out, OpenPeriod{
			Key:   key,
			Start: s,
			Cost:  float64(a.sliceCents(s, e, pStart, pEnd)) / 100,
			// Complete (billable) only once the period has FULLY elapsed: its
			// exclusive end must fall strictly before the day-after-today cutoff, so
			// the running period is deferred even on its own last calendar day and
			// becomes billable when the next period begins. The accrued balance still
			// owes the running month in full; only the invoice defers it. This matches
			// the "running period deferred" design and the period-lock tests. (An
			// earlier `!end.After(DayAfter(asOf))` billed a period on its last day, so
			// on a month's final day, e.g. 2026-08-31, the running month was
			// double-counted into the invoice.)
			Complete: end.Before(DayAfter(asOf)),
		})
	})
	return out
}

// Covers reports whether this agreement applies to the given vehicle. An empty
// VehicleIDs set means "all of the person's vehicles".
func (a *FlatRatePeriod) Covers(vehicleID int64) bool {
	if len(a.VehicleIDs) == 0 {
		return true
	}
	for _, id := range a.VehicleIDs {
		if id == vehicleID {
			return true
		}
	}
	return false
}

// window returns the agreement's active interval intersected with [from, to).
func (a *FlatRatePeriod) window(from, to time.Time) (time.Time, time.Time) {
	s := maxTime(a.StartDate, from)
	e := to
	// EndDate is inclusive: the agreement covers through its last day, so the
	// half-open cost window extends to the start of the following day.
	if a.EndDate != nil {
		if endIncl := a.EndDate.AddDate(0, 0, 1); endIncl.Before(e) {
			e = endIncl
		}
	}
	return s, e
}

// CostInRange returns the agreement's prorated cost within [from, to),
// constrained to its own window.
func (a *FlatRatePeriod) CostInRange(from, to time.Time) float64 {
	s, e := a.window(from, to)
	if !e.After(s) {
		return 0
	}
	if len(a.RateChanges) == 0 && len(a.Pauses) == 0 {
		return prorate(a.Amount, a.Period, s, e)
	}
	var total int64
	walkSubPeriods(a.Period, s, e, func(ss, ee, pStart, pEnd time.Time) {
		total += a.sliceCents(ss, ee, pStart, pEnd)
	})
	return float64(total) / 100
}

// AccruedAsOf returns the agreement cost accrued through asOf (inclusive).
func (a *FlatRatePeriod) AccruedAsOf(asOf time.Time) float64 {
	return a.CostInRange(a.StartDate, DayAfter(asOf))
}

// RecurringCharge is a person-level extra cost that accrues per period like rent
// ("Wiederkehrende Nebenkosten") and is settled per period, billed on top of the
// flat-rate / per-vehicle rent. Its accrual and per-period payment math reuse the
// flat-rate period logic via AsPeriod.
type RecurringCharge struct {
	ID          int64      `json:"id"`
	PersonID    int64      `json:"person_id"`
	VehicleID   *int64     `json:"vehicle_id"` // nil = person-level, directly payable
	Description string     `json:"description"`
	Amount      float64    `json:"amount"`
	Period      string     `json:"period"` // monthly | yearly
	StartDate   time.Time  `json:"start_date"`
	EndDate     *time.Time `json:"end_date"` // nil = open-ended
	// Paid is DERIVED (not stored): every completed period is paid in full. There
	// is no sticky master flag any more — the "bezahlt" slider writes per-period
	// keys for the completed periods only, so later periods become owed again
	// (migration 077, BIL-01). AsPeriod therefore never passes it on.
	Paid        bool     `json:"paid"`
	PaidPeriods []string `json:"paid_periods"`
	// InvoicePaidPeriods lists the sub-period keys billed on a fully paid,
	// non-canceled invoice (read-only, derived like FlatRatePeriod's).
	InvoicePaidPeriods []string           `json:"invoice_paid_periods,omitempty"`
	PaidFixed          map[string]float64 `json:"paid_fixed,omitempty"`
	CreatedAt          time.Time          `json:"created_at"`
	UpdatedAt          time.Time          `json:"updated_at"`

	// Derived (not stored).
	Accrued      float64            `json:"accrued"`
	Settled      bool               `json:"settled"`
	PeriodCosts  map[string]float64 `json:"period_costs,omitempty"`
	VehicleLabel string             `json:"vehicle_label,omitempty"` // display label when bound
	// Pauses: Ruhezeiten des gebundenen Gefährts — gebundene Nebenkosten ruhen mit.
	Pauses []Pause `json:"-"`
}

// AsPeriod returns a FlatRatePeriod view so the recurring charge reuses the exact
// prorated accrual and per-period payment math as flat-rate agreements. A bound
// charge carries its vehicle id so coverage/settlement can attribute it. Only the
// per-period keys settle: the derived Paid must never act as a master flag, which
// would settle periods that have not happened yet.
func (rc *RecurringCharge) AsPeriod() FlatRatePeriod {
	vids := []int64{}
	if rc.VehicleID != nil {
		vids = []int64{*rc.VehicleID}
	}
	return FlatRatePeriod{
		Amount: rc.Amount, Period: rc.Period, StartDate: rc.StartDate, EndDate: rc.EndDate,
		PaidPeriods: rc.PaidPeriods, PaidFixed: rc.PaidFixed, VehicleIDs: vids, Pauses: rc.Pauses,
	}
}

// CompletePeriodsPaid reports whether at least one period has completed as of
// asOf and every completed period is paid in full (a whole-period key, or no
// cost). The running period does not count: it is owed until it closes.
func (a *FlatRatePeriod) CompletePeriodsPaid(asOf time.Time) bool {
	paid := a.paidKeySet()
	seen := false
	for _, per := range a.ElapsedPeriodsDetailed(asOf) {
		if !per.Complete {
			continue
		}
		seen = true
		if !a.Paid && !paid[per.Key] && toCents(per.Cost) > 0 {
			return false
		}
	}
	return seen
}

// Category is a centrally-managed vehicle type with default pricing.
type Category struct {
	ID                 int64   `json:"id"`
	Name               string  `json:"name"`
	DefaultMonthlyCost float64 `json:"default_monthly_cost"`
	DefaultYearlyCost  float64 `json:"default_yearly_cost"`
	RatesSynced        bool    `json:"rates_synced"`
	// Standardmaße für den Garagenplaner: erste Näherung für Gefährte dieser
	// Kategorie OHNE eigene Messung; eigene Maße am Gefährt gewinnen immer
	// (Hundert 80). Nil = keine Vorgabe.
	DefaultLengthM *float64 `json:"default_length_m,omitempty"`
	DefaultWidthM  *float64 `json:"default_width_m,omitempty"`
	DefaultHeightM *float64 `json:"default_height_m,omitempty"`
	DefaultWeightT *float64 `json:"default_weight_t,omitempty"`
	// Archived hides a tariff from the pickers (new vehicle / agreement) while
	// keeping it valid for existing vehicles, whose rate is locked anyway.
	Archived  bool      `json:"archived"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
	// ActiveVehicles counts the reserved and stored, non-archived vehicles of this
	// tariff (derived, only in the list response; Hallenblick tariff rows).
	ActiveVehicles int `json:"active_vehicles"`
}

// DayRange is the span of days [From, Until).
type DayRange struct{ From, Until time.Time }

// Vehicle is a stored conveyance belonging to a Person.
//
// Rate is normally the effective price per billing period, locked onto the
// vehicle when it is created or edited. CostOverride is also the compatibility
// marker for deliberate zero-price rows; only old rate=0/override=NULL records
// retain their historical live-category fallback.
type Vehicle struct {
	ID            int64      `json:"id"`
	PersonID      int64      `json:"person_id"`
	CategoryID    int64      `json:"category_id"`
	Label         string     `json:"label"`
	LicensePlate  string     `json:"license_plate"`
	Notes         string     `json:"notes"`
	BillingPeriod string     `json:"billing_period"`
	Rate          float64    `json:"rate"`
	CostOverride  *float64   `json:"cost_override"`
	StartDate     time.Time  `json:"start_date"`
	EndDate       *time.Time `json:"end_date"`
	Status        string     `json:"status"`
	ReservedFrom  *time.Time `json:"reserved_from"`
	ReservedUntil *time.Time `json:"reserved_until"`
	Paid          bool       `json:"paid"`
	// PaidThrough is the last day (inclusive) of rent the settlement behind Paid
	// covers — the day its money was booked. Rent after it is owed and invoiced per
	// completed period; nil = nothing settled (migration 077, BIL-02).
	PaidThrough   *time.Time `json:"paid_through,omitempty"`
	NeedsPower    bool       `json:"needs_power"`    // Ladebedarf (Strom) — Garagenplaner only, no billing effect
	PlannerSymbol *string    `json:"planner_symbol"` // override the category top-view symbol; nil = automatic
	// Archived marks a closed vehicle (cancelled, or collected + paid) that has
	// been tidied out of the active lists. Archived vehicles are read-only until
	// reactivated, but still count in all billing and statistics.
	Archived  bool      `json:"archived"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	// Derived / joined fields (not stored directly).
	CategoryName  string  `json:"category_name,omitempty"`
	PersonName    string  `json:"person_name,omitempty"`
	AccruedCost   float64 `json:"accrued_cost"`
	EffectiveRate float64 `json:"effective_rate"`
	IsActive      bool    `json:"is_active"`
	PhotoCount    int     `json:"photo_count"`
	// Garagenplaner location (joined): the hall the Gefährt's spot belongs to (SpotID
	// itself is the stored field below). Empty when the Gefährt is not placed.
	HallID   *int64 `json:"hall_id,omitempty"`
	HallName string `json:"hall_name,omitempty"`
	// FlatRateCovered is true when at least one flat-rate agreement covers this
	// vehicle (bound = billed entirely via the Pauschale, never per-vehicle).
	// FlatRateActive is true only when such an agreement's window includes today.
	// UncoveredCost is what the vehicle owes individually: 0 for bound vehicles
	// (ownership model — the Pauschale is the only charge), so the per-vehicle
	// paid marker is redundant for them. Rent invoiced outside the Pauschale is owed
	// through its invoice and counts in the balance, not here.
	FlatRateCovered bool    `json:"flat_rate_covered"`
	FlatRateActive  bool    `json:"flat_rate_active"`
	UncoveredCost   float64 `json:"uncovered_cost"`
	// Invoiced is true when a non-canceled invoice bills this vehicle (settle via
	// the invoice, not the per-vehicle slider). InvoiceOpen is true while at least
	// one covering invoice is not fully paid; when Invoiced && !InvoiceOpen the
	// vehicle is settled through a paid invoice (shown as "bezahlt", archivable).
	Invoiced    bool `json:"invoiced"`
	InvoiceOpen bool `json:"invoice_open"`
	// InvoicedRent are the days an active invoice bills as this vehicle's own rent.
	// Loaded only where the balance is computed; see handlers.invoicedOwnRent.
	InvoicedRent []DayRange `json:"-"`

	// RateChanges: Preisänderungen der Wertsicherung (Ausbau 29); Rate bleibt der
	// ursprünglich vereinbarte Satz, EffectiveRate zeigt den heute gültigen.
	RateChanges []RateChange `json:"rate_changes,omitempty"`
	// Pauses: Ruhezeiten, in denen die Berechnung ruht.
	Pauses []Pause `json:"pauses,omitempty"`

	// SpotID is the (optional) physical Stellplatz this Gefährt stands on — a
	// purely organizational link (Garagenplaner) with no effect on billing.
	// SpotLabel/SpotPath are display-only ("Garage · Halle · A1").
	SpotID    *int64 `json:"spot_id,omitempty"`
	SpotLabel string `json:"spot_label,omitempty"`
	SpotPath  string `json:"spot_path,omitempty"`

	// Physical dimensions (meters / tonnes) for the Garagenplaner's fit checks.
	// Nullable — an unmeasured Gefährt skips the height/weight/footprint warnings.
	LengthM *float64 `json:"length_m,omitempty"`
	WidthM  *float64 `json:"width_m,omitempty"`
	HeightM *float64 `json:"height_m,omitempty"`
	WeightT *float64 `json:"weight_t,omitempty"`
}

// ServiceType is a catalog entry for a chargeable extra service.
type ServiceType struct {
	ID            int64   `json:"id"`
	Name          string  `json:"name"`
	DefaultAmount float64 `json:"default_amount"`
	// Archived hides the service from the "Aus Katalog" picker while keeping it
	// listed; existing charges are snapshots and are unaffected.
	Archived  bool      `json:"archived"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Charge is an extra line item (service) billed to a person/vehicle.
type Charge struct {
	ID          int64     `json:"id"`
	PersonID    int64     `json:"person_id"`
	VehicleID   *int64    `json:"vehicle_id"`
	Description string    `json:"description"`
	Amount      float64   `json:"amount"`
	Quantity    float64   `json:"quantity"`
	ChargedOn   time.Time `json:"charged_on"`
	CreatedAt   time.Time `json:"created_at"`
	PersonName  string    `json:"person_name,omitempty"`
	Total       float64   `json:"total"`
	// Paid is the charge's own settle flag, used when it is not bound to a
	// vehicle. Bound charges instead follow VehiclePaid.
	Paid        bool `json:"paid"`
	VehiclePaid bool `json:"vehicle_paid"`
	// Invoiced is set when at least one non-canceled invoice bills this charge;
	// InvoiceOpen is true while such an invoice is not fully paid. Invoiced &&
	// !InvoiceOpen means the charge is settled through a paid Rechnung (shown as
	// "bezahlt · Rechnung"), mirroring the vehicle's derived invoice status — so a
	// bound Zusatzkosten billed on a paid invoice no longer lingers as "offen".
	Invoiced     bool   `json:"invoiced"`
	InvoiceOpen  bool   `json:"invoice_open"`
	VehicleLabel string `json:"vehicle_label,omitempty"`
}

// StatusChange is one entry in a vehicle's status history.
type StatusChange struct {
	ID        int64     `json:"id"`
	VehicleID int64     `json:"vehicle_id"`
	OldStatus string    `json:"old_status"`
	NewStatus string    `json:"new_status"`
	Note      string    `json:"note"`
	ChangedBy string    `json:"changed_by"`
	CreatedAt time.Time `json:"created_at"`
}

// AuditEntry records a change made by a user. Changes, when present, holds the
// per-field before/after values as {"field": {"old": ..., "new": ...}}.
type AuditEntry struct {
	ID        int64           `json:"id"`
	UserID    *int64          `json:"user_id"`
	Username  string          `json:"username"`
	Action    string          `json:"action"`
	Entity    string          `json:"entity"`
	EntityID  *int64          `json:"entity_id"`
	Summary   string          `json:"summary"`
	Changes   json.RawMessage `json:"changes,omitempty"`
	CreatedAt time.Time       `json:"created_at"`
}

// SessionInfo describes an active login session (for session management).
type SessionInfo struct {
	Token     string    `json:"token"`
	UserAgent string    `json:"user_agent"`
	IP        string    `json:"ip"`
	Current   bool      `json:"current"`
	LastSeen  time.Time `json:"last_seen"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// EffectiveRateFor returns the rate that applies to this vehicle. Rate is the
// locked price for current rows. CostOverride and the category defaults remain
// compatibility fallbacks for legacy rows whose rate was never backfilled.
// A deliberate free booking is represented by a zero CostOverride pointer.
func (v *Vehicle) EffectiveRateFor(cat Category) float64 {
	if v.Rate != 0 {
		return v.Rate
	}
	if v.CostOverride != nil {
		return *v.CostOverride
	}
	if v.BillingPeriod == BillingYearly {
		return cat.DefaultYearlyCost
	}
	return cat.DefaultMonthlyCost
}

// AsPeriod ist die Abrechnungssicht des Gefährts: derselbe Periodenweg wie Pauschalen
// und wiederkehrende Kosten, mit dem vereinbarten Satz, seinen Preisänderungen und
// Ruhezeiten. Rechnung, Saldo und Anzeige rechnen alle hierüber.
func (v *Vehicle) AsPeriod(cat Category) FlatRatePeriod {
	return FlatRatePeriod{
		Amount: v.EffectiveRateFor(cat), Period: v.BillingPeriod,
		StartDate: v.StartDate, EndDate: v.EndDate,
		RateChanges: v.RateChanges, Pauses: v.Pauses,
	}
}

// RateAt liefert den am Tag t gültigen Satz (vereinbart oder nach Wertsicherung).
func (v *Vehicle) RateAt(cat Category, t time.Time) float64 {
	p := v.AsPeriod(cat)
	return p.rateAt(t)
}

// CostInRange computes the accrued cost for the vehicle within [from, to).
// The vehicle's own start/end dates further constrain the interval (EndDate is
// inclusive: the vehicle occupies the space through its last day). Ohne
// Preisänderungen und Ruhezeiten ist das genau prorate(EffectiveRateFor, …).
func (v *Vehicle) CostInRange(cat Category, from, to time.Time) float64 {
	p := v.AsPeriod(cat)
	return p.CostInRange(from, to)
}

// AccruedCostAsOf returns the total cost accrued from the start date until the
// earlier of the end date or asOf.
func (v *Vehicle) AccruedCostAsOf(cat Category, asOf time.Time) float64 {
	return v.CostInRange(cat, v.StartDate, DayAfter(asOf))
}

// YearStat is the aggregated cost for a person in a single calendar year.
type YearStat struct {
	Year         int     `json:"year"`
	Cost         float64 `json:"cost"`
	VehicleCount int     `json:"vehicle_count"`
	Paid         bool    `json:"paid"` // flat-rate per-year paid status
}

// --- Stellplatz-/Hallen-Verwaltung (Garagenplaner) ---
//
// A purely organizational spatial layer (garage → hall → spot) that records
// where a Gefährt physically stands. Geometry is opaque JSON the frontend planner
// owns; the backend stores and returns it verbatim.

// Garage is a physical location/building that groups halls.
type Garage struct {
	ID        int64     `json:"id"`
	Name      string    `json:"name"`
	SortOrder int       `json:"sort_order"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	// HallCount is a derived count for the garage list (not stored).
	HallCount int `json:"hall_count,omitempty"`
}

// Hall is a floor/area within a Garage. Geometry holds the planner's freeform
// floor boundary, scale calibration, exclusion zones and view transform.
type Hall struct {
	ID        int64           `json:"id"`
	GarageID  int64           `json:"garage_id"`
	Name      string          `json:"name"`
	Geometry  json.RawMessage `json:"geometry"`
	SortOrder int             `json:"sort_order"`
	CreatedAt time.Time       `json:"created_at"`
	UpdatedAt time.Time       `json:"updated_at"`

	// Rev counts the writes of Geometry; a client sends back the one it loaded.
	Rev int `json:"rev"`

	// SpotCount is a derived count for the hall list (not stored).
	SpotCount int `json:"spot_count,omitempty"`
	// Draft names who holds an unpublished layout draft, if there is one.
	Draft any `json:"draft,omitempty"`
}

// Spot is a single Stellplatz placed on a hall floor. Geometry holds the block's
// position/size/rotation on that floor.
type Spot struct {
	ID        int64           `json:"id"`
	HallID    int64           `json:"hall_id"`
	Label     string          `json:"label"`
	Geometry  json.RawMessage `json:"geometry"`
	CreatedAt time.Time       `json:"created_at"`
	UpdatedAt time.Time       `json:"updated_at"`

	// Derived: the Gefährt currently standing on this spot, if any (1:1), with the
	// physical data the planner needs for its fit checks and the click→Mieter jump.
	VehicleID     *int64   `json:"vehicle_id,omitempty"`
	VehicleLabel  string   `json:"vehicle_label,omitempty"`
	VehicleType   string   `json:"vehicle_type,omitempty"`
	PersonID      *int64   `json:"person_id,omitempty"`
	PersonName    string   `json:"person_name,omitempty"`
	LengthM       *float64 `json:"length_m,omitempty"`
	WidthM        *float64 `json:"width_m,omitempty"`
	HeightM       *float64 `json:"height_m,omitempty"`
	WeightT       *float64 `json:"weight_t,omitempty"`
	NeedsPower    bool     `json:"needs_power"`              // Ladebedarf of the Gefährt on this spot
	PlannerSymbol *string  `json:"planner_symbol,omitempty"` // per-vehicle symbol override
	PhotoID       *int64   `json:"photo_id,omitempty"`       // first photo of the Gefährt (foto mode)
	// Away: das Gefährt ist kurz weg (Ruhezeit läuft); der gehaltene Platz bleibt belegt.
	Away bool `json:"away,omitempty"`
	// Hallenansicht (search, "Abholung in N Tagen", "Wieder da"); no amounts.
	LicensePlate  string  `json:"license_plate,omitempty"`
	VehicleStatus string  `json:"vehicle_status,omitempty"`
	StartDate     *string `json:"start_date,omitempty"`
	EndDate       *string `json:"end_date,omitempty"`
	PauseID       *int64  `json:"pause_id,omitempty"`
	// Held: an unended pause names this spot as the place its vehicle returns to.
	Held bool `json:"held,omitempty"`
	// VehicleClosed: archived, collected or cancelled. Taken off the plan, the vehicle could not
	// be placed again (placeVehicleTx refuses it), so a client neither plans nor promises that.
	VehicleClosed bool `json:"vehicle_closed,omitempty"`
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
