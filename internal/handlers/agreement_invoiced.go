package handlers

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

// agreementOverInvoicedRentTx rejects a Pauschale that would newly cover days whose
// rent an active invoice already bills to the vehicle itself: the Pauschale would
// bill the same days again. It returns the message for the operator, or "".
//
// Only NEW coverage counts. Days the stored agreement (id) already covers are left
// alone, so a Pauschale saved before this rule stays editable. The caller holds the
// person lock that CreateInvoice takes, so no invoice can appear in between.
func agreementOverInvoicedRentTx(ctx context.Context, tx pgx.Tx, personID, id int64, cand models.FlatRatePeriod) (string, error) {
	var old *models.FlatRatePeriod
	if id != 0 {
		o := models.FlatRatePeriod{}
		err := tx.QueryRow(ctx, `SELECT start_date, end_date FROM flat_rate_periods WHERE id=$1 FOR UPDATE`, id).
			Scan(&o.StartDate, &o.EndDate)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		if err == nil {
			if o.VehicleIDs, err = currentAgreementVehicles(ctx, tx, id); err != nil {
				return "", err
			}
			old = &o
		}
	}
	rows, err := tx.Query(ctx,
		`SELECT v.id, COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), 'Gefährt'), v.start_date, v.end_date,
		        s.period_key, i.number, i.issued_on
		   FROM invoice_source s
		   JOIN invoices i ON i.id = s.invoice_id
		   JOIN vehicles v ON v.id = s.ref_id
		  WHERE s.kind = 'vehicle' AND v.person_id = $1 AND NOT i.canceled
		  ORDER BY v.id, s.period_key`, personID)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var label, number string
	var billedUntil time.Time // exclusive
	for rows.Next() {
		var vid int64
		var vLabel, key, vNumber string
		var vStart, issued time.Time
		var vEnd *time.Time
		if err := rows.Scan(&vid, &vLabel, &vStart, &vEnd, &key, &vNumber, &issued); err != nil {
			return "", err
		}
		// The billed days: the period, cut to the vehicle's own stay.
		from, until := vStart, periodKeyEnd(key)
		if key == "" { // before migration 029 the whole rent up to the invoice was billed at once
			until = models.DayAfter(issued)
		} else if s := periodKeyStart(key); s.After(from) {
			from = s
		}
		if vEnd != nil {
			until = earlier(until, models.DayAfter(*vEnd))
		}
		nf, nu := coveredDays(&cand, vid, from, until)
		if !nf.Before(nu) {
			continue
		}
		if old != nil {
			if of, ou := coveredDays(old, vid, from, until); of.Before(ou) && !nf.Before(of) && !nu.After(ou) {
				continue // already covered by the stored agreement
			}
		}
		if until.After(billedUntil) {
			label, number, billedUntil = vLabel, vNumber, until
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if billedUntil.IsZero() {
		return "", nil
	}
	return fmt.Sprintf("Einstellplatz „%s“ ist bis %s bereits fakturiert (Rechnung %s) – Pauschale frühestens ab %s beginnen oder die Rechnung zuerst stornieren",
		strings.TrimSpace(label), billedUntil.AddDate(0, 0, -1).Format("02.01.2006"), number, billedUntil.Format("02.01.2006")), nil
}

// coveredDays returns the part of [from, until) in which a covers the vehicle; the
// range is empty when it does not.
func coveredDays(a *models.FlatRatePeriod, vehicleID int64, from, until time.Time) (time.Time, time.Time) {
	if !a.Covers(vehicleID) {
		return from, from
	}
	if a.StartDate.After(from) {
		from = a.StartDate
	}
	if a.EndDate != nil {
		until = earlier(until, models.DayAfter(*a.EndDate))
	}
	return from, until
}

func earlier(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// periodKeyStart is the first day of a sub-period key ("YYYY-MM" or "YYYY"), zero
// on a bad key.
func periodKeyStart(key string) time.Time {
	for _, layout := range []string{"2006-01", "2006"} {
		if t, err := time.Parse(layout, key); err == nil {
			return t
		}
	}
	return time.Time{}
}
