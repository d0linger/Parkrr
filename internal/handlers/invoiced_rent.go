package handlers

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/preining/parkrr/internal/models"
)

// billedEndSQL is the vehicle's end date as an invoice position (s, i, v) saw it. A
// position with a period names its days, and guardInvoicedPartialExtension and
// endDateRetractsBelowInvoiced keep the end date from moving within them, so today's
// date will do. An old position without a period billed up to the end date of that
// time; the first change after the invoice still has it in the audit log. The log is
// only trusted while it still reaches back before the invoice: the retention
// (PARKRR_AUDIT_RETENTION_DAYS, 7 years) removes the oldest entries first, and a later
// change would name another date. After that, today's date is used.
const billedEndSQL = `CASE WHEN s.period_key = ''
	AND EXISTS (SELECT 1 FROM audit_log o WHERE o.entity = 'vehicle' AND o.created_at <= i.created_at)
	AND EXISTS (SELECT 1 ` + endChangedSinceSQL + `)
	THEN (SELECT left(a.changes->'end_date'->>'old', 10)::date ` + endChangedSinceSQL + ` ORDER BY a.id LIMIT 1)
	ELSE v.end_date END`

const endChangedSinceSQL = `FROM audit_log a WHERE a.entity = 'vehicle' AND a.entity_id = v.id
	AND a.created_at > i.created_at AND a.changes->'end_date' IS NOT NULL`

// setInvoicedRent fills InvoicedRent: the days whose rent an active invoice bills to
// the vehicle itself. Only a person with a Pauschale needs it (see invoicedOwnRent),
// so the query skips everybody else.
func setInvoicedRent(ctx context.Context, q dbQuerier, vehicles []models.Vehicle) error {
	if len(vehicles) == 0 {
		return nil
	}
	byID := make(map[int64]*models.Vehicle, len(vehicles))
	ids := make([]int64, 0, len(vehicles))
	for i := range vehicles {
		byID[vehicles[i].ID] = &vehicles[i]
		ids = append(ids, vehicles[i].ID)
	}
	rows, err := q.Query(ctx,
		`SELECT s.ref_id, s.period_key, i.issued_on, `+billedEndSQL+`
		   FROM invoice_source s
		   JOIN invoices i ON i.id = s.invoice_id
		   JOIN vehicles v ON v.id = s.ref_id
		  WHERE s.kind = 'vehicle' AND NOT i.canceled AND s.ref_id = ANY($1)
		    AND EXISTS (SELECT 1 FROM flat_rate_periods f WHERE f.person_id = v.person_id)
		  ORDER BY s.ref_id, s.period_key`, ids)
	if err != nil {
		return fmt.Errorf("load invoiced rent: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var key string
		var issued time.Time
		var end *time.Time
		if err := rows.Scan(&id, &key, &issued, &end); err != nil {
			return fmt.Errorf("scan invoiced rent: %w", err)
		}
		if v := byID[id]; v != nil {
			from, until := invoicedDays(v.StartDate, end, key, issued)
			if from.Before(until) {
				v.InvoicedRent = append(v.InvoicedRent, models.DayRange{From: from, Until: until})
			}
		}
	}
	return rows.Err()
}

// invoicedDays returns the days [from, until) an invoice position bills to a vehicle:
// the position's period, cut to the vehicle's stay as billed (billedEndSQL). Positions
// from before vehicles were invoiced per period have none; they billed the whole rent
// up to the invoice.
func invoicedDays(start time.Time, end *time.Time, key string, issued time.Time) (from, until time.Time) {
	from, until = start, periodKeyEnd(key)
	if key == "" {
		until = models.DayAfter(issued)
	} else if s := periodKeyStart(key); s.After(from) {
		from = s
	}
	if end != nil {
		until = earlier(until, models.DayAfter(*end))
	}
	return from, until
}

// mergeDays joins overlapping and adjacent ranges, so a day two invoices name (the
// first part of a month and later its rest, or an undated old position) counts once.
func mergeDays(ranges []models.DayRange) []models.DayRange {
	sorted := slices.Clone(ranges)
	slices.SortFunc(sorted, func(a, b models.DayRange) int { return a.From.Compare(b.From) })
	var out []models.DayRange
	for _, d := range sorted {
		if n := len(out); n > 0 && !d.From.After(out[n-1].Until) {
			if d.Until.After(out[n-1].Until) {
				out[n-1].Until = d.Until
			}
			continue
		}
		out = append(out, d)
	}
	return out
}

// invoicedOwnRent is the rent a vehicle still owes itself although it belongs to a
// Pauschale: the days that were invoiced as its own rent and that no Pauschale
// covers. Without it the balance would forget an issued invoice, and paying that
// invoice would turn into a credit. Days that were never invoiced stay free — the
// Pauschale is the vehicle's only other charge (ownership model).
func invoicedOwnRent(v *models.Vehicle, cat models.Category, covering []models.FlatRatePeriod) []models.FlatRatePeriod {
	open := mergeDays(v.InvoicedRent)
	for i := range covering {
		var rest []models.DayRange
		for _, d := range open {
			from, until := coveredDays(&covering[i], v.ID, d.From, d.Until)
			if !from.Before(until) {
				rest = append(rest, d)
				continue
			}
			if d.From.Before(from) {
				rest = append(rest, models.DayRange{From: d.From, Until: from})
			}
			if until.Before(d.Until) {
				rest = append(rest, models.DayRange{From: until, Until: d.Until})
			}
		}
		open = rest
	}
	out := make([]models.FlatRatePeriod, 0, len(open))
	for _, d := range open {
		p := v.AsPeriod(cat)
		last := d.Until.AddDate(0, 0, -1)
		p.StartDate, p.EndDate = d.From, &last
		out = append(out, p)
	}
	return out
}
