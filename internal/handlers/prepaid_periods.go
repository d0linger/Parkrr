package handlers

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

type prepaidPeriod struct {
	personID, refID int64
	kind, key       string
}

// BookPrepaidPeriods books the Zahlungseingang for periods that were marked paid in
// full while they were still running. The toggle leaves those off-book because their
// cost is not final yet; once the period is complete, nothing came back to book them
// and the income stayed missing from the payments list and the tax year.
//
// The payment is dated on the day the period was marked (that is when the money
// came in) and attributed to whoever marked it. Only periods whose marking is on
// record as "paid while running" are booked: flags carried over from the old master
// switch are off-book on purpose and stay that way (see markedPaidAt).
//
// Safe to repeat: a period that has a payment, even a reversed one, is skipped.
// skipped counts periods whose tax year is closed. A period that fails is reported
// in err and does not hold up the others.
func (h *Handler) BookPrepaidPeriods(ctx context.Context) (booked, skipped int, err error) {
	// In another order each time: periods that stay candidates (inherited flags, closed
	// tax years) must not take the time of a run that is cut short from the same ones.
	rows, err := h.Pool.Query(ctx,
		`SELECT * FROM (
		 SELECT f.person_id, f.id, 'agreement', pp.period_key
		   FROM flat_rate_period_payments pp JOIN flat_rate_periods f ON f.id = pp.period_id
		  WHERE pp.amount IS NULL
		    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.settles_kind='agreement' AND p.settles_ref=f.id AND p.settles_period=pp.period_key)
		 UNION ALL
		 SELECT rc.person_id, rc.id, 'recurring', k.key
		   FROM recurring_charges rc CROSS JOIN LATERAL unnest(rc.paid_periods) AS k(key)
		  WHERE NOT EXISTS (SELECT 1 FROM payments p WHERE p.settles_kind='recurring' AND p.settles_ref=rc.id AND p.settles_period=k.key)
		 ) AS candidates ORDER BY random()`)
	if err != nil {
		return 0, 0, err
	}
	candidates, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (c prepaidPeriod, err error) {
		err = row.Scan(&c.personID, &c.refID, &c.kind, &c.key)
		return c, err
	})
	if err != nil {
		return 0, 0, err
	}
	now := h.now()
	var failed []error
	for _, c := range candidates {
		var ok bool
		err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) (err error) {
			ok, err = bookPrepaidPeriodTx(ctx, tx, c, now)
			return err
		})
		var conflict *settlementConflictError
		switch {
		case errors.As(err, &conflict):
			skipped++
		case err != nil:
			failed = append(failed, fmt.Errorf("book prepaid %s %d %s: %w", c.kind, c.refID, c.key, err))
			if ctx.Err() != nil {
				return booked, skipped, errors.Join(failed...)
			}
		case ok:
			booked++
		}
	}
	return booked, skipped, errors.Join(failed...)
}

// bookPrepaidPeriodTx decides and books one candidate under the person lock that
// invoices and paid toggles take; everything is read again after acquiring it.
func bookPrepaidPeriodTx(ctx context.Context, tx pgx.Tx, c prepaidPeriod, now time.Time) (bool, error) {
	if err := lockInvoicePersonTx(ctx, tx, c.personID); err != nil {
		return false, err
	}
	p, partial, stillPaid, err := periodMarkTx(ctx, tx, c)
	if err != nil || !stillPaid || partial != nil {
		return false, err
	}
	amount, complete := periodPaymentAmount(p, c.key, nil, now)
	if !complete || amount < 0.005 {
		return false, nil
	}
	var hasPayment bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM payments WHERE settles_kind=$1 AND settles_ref=$2 AND settles_period=$3)`,
		c.kind, c.refID, c.key).Scan(&hasPayment); err != nil || hasPayment {
		return false, err
	}
	if invoiced, err := periodInvoicedTx(ctx, tx, c.kind, c.refID, c.key); err != nil || invoiced {
		return false, err
	}
	markedOn, markedBy, prepaid, err := markedWhileRunning(ctx, tx, c, p)
	if err != nil || !prepaid {
		return false, err
	}
	// Marked before the period began, under terms changed since: no evidence of money.
	if !slices.Contains(p.ElapsedPeriodKeys(markedOn), c.key) {
		return false, nil
	}
	ruleYear := time.Date(taxRuleYear(markedOn, c.kind, c.key), 1, 1, 0, 0, 0, 0, time.UTC)
	if err := protectPaymentChangesTx(ctx, tx, nil, markedOn, ruleYear); err != nil {
		return false, err
	}
	var id int64
	if err := tx.QueryRow(ctx,
		`INSERT INTO payments (person_id, amount, paid_on, method, note, auto, settles_kind, settles_ref, settles_period, created_by)
		 VALUES ($1,$2,$3,'bar',$4,true,$5,$6,$7,(SELECT id FROM users WHERE id=$8)) RETURNING id`,
		c.personID, amount, markedOn, periodPaymentNote(c.kind, c.key), c.kind, c.refID, c.key, markedBy).Scan(&id); err != nil {
		return false, err
	}
	return true, auditExec(ctx, tx, 0, "system", "create", "payment", id,
		"Vorauszahlung nach Periodenende gebucht: "+periodPaymentNote(c.kind, c.key),
		auditSnapshot(map[string]any{"person_id": c.personID, "amount": amount, "paid_on": markedOn.Format(dateLayout),
			"settles_kind": c.kind, "settles_ref": c.refID, "settles_period": c.key}))
}

// periodMarkTx loads the billing view of the period's source row and its paid mark as
// they are now; the caller holds the person lock. A partial payment has its amount, a
// period paid in full has none.
func periodMarkTx(ctx context.Context, tx pgx.Tx, c prepaidPeriod) (p models.FlatRatePeriod, partial *float64, paid bool, err error) {
	if c.kind == "recurring" {
		rc, err := scanRecurring(tx.QueryRow(ctx, recurringSelect+` WHERE rc.id=$1 AND rc.person_id=$2 FOR UPDATE OF rc`, c.refID, c.personID))
		if errors.Is(err, pgx.ErrNoRows) {
			return p, nil, false, nil
		}
		if err != nil {
			return p, nil, false, err
		}
		if fixed, ok := rc.PaidFixed[c.key]; ok { // wins over a full mark, as in the backfill
			return rc.AsPeriod(), &fixed, true, nil
		}
		return rc.AsPeriod(), nil, slices.Contains(rc.PaidPeriods, c.key), nil
	}
	err = tx.QueryRow(ctx,
		`SELECT f.id, f.person_id, f.amount, f.period, f.start_date, f.end_date, pp.amount
		   FROM flat_rate_periods f JOIN flat_rate_period_payments pp ON pp.period_id=f.id
		  WHERE f.id=$1 AND f.person_id=$2 AND pp.period_key=$3
		    FOR UPDATE OF f`, c.refID, c.personID, c.key).
		Scan(&p.ID, &p.PersonID, &p.Amount, &p.Period, &p.StartDate, &p.EndDate, &partial)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, nil, false, nil
	}
	return p, partial, err == nil, err
}

// markedWhileRunning reports whether the period was marked paid in full before it
// was complete, and if so when and by whom. Such a period belongs to
// BookPrepaidPeriods; BackfillPeriodPayments, which does not know the date, asks here
// too and leaves it alone. Marked after completion, the toggle booked it itself.
func markedWhileRunning(ctx context.Context, tx pgx.Tx, c prepaidPeriod, p models.FlatRatePeriod) (on time.Time, by *int64, yes bool, err error) {
	on, by, err = markedPaidAt(ctx, tx, c)
	if errors.Is(err, pgx.ErrNoRows) {
		return on, nil, false, nil
	}
	if err != nil {
		return on, nil, false, err
	}
	_, wasComplete := periodPaymentAmount(p, c.key, nil, on)
	return on, by, !wasComplete, nil
}

// markedPaidAt returns the business day on which, and by whom, the current "paid"
// mark of the period was set: the latest one, since entries are written in the order
// in which the requests got the person lock. The day is the one on which the request
// was accepted (marked_on; entries from before it existed have only the start of their
// transaction). The audit trail is the evidence: it is written in the
// marking's own transaction and kept forever for both kinds. pgx.ErrNoRows means
// nobody marked this very period, e.g. a flag written when a master switch was
// split into periods.
func markedPaidAt(ctx context.Context, tx pgx.Tx, c prepaidPeriod) (on time.Time, by *int64, err error) {
	if c.kind == "agreement" {
		// Not before its flag: that one may come from the old master switch, long after
		// a mark that no longer counts. The entry of the transaction that wrote the flag
		// has the flag's time; from its id on, marks count. Their own time does not tell:
		// a request may have begun first and got the lock later. Without such an entry
		// only the time is left.
		err = tx.QueryRow(ctx,
			`SELECT COALESCE((a.changes->'marked_on'->>'new')::date, a.created_at::date), a.user_id
			   FROM audit_log a JOIN flat_rate_period_payments pp ON pp.period_id=$1 AND pp.period_key=$2
			        AND COALESCE(a.id >= (SELECT min(o.id) FROM audit_log o
			              WHERE o.entity='flatrate' AND o.entity_id=$1 AND o.created_at=pp.created_at),
			            a.created_at >= pp.created_at)
			  WHERE a.entity='flatrate' AND a.entity_id=$1
			    AND a.changes->'period'->>'new'=$2 AND a.changes->'paid'->>'new'='true'
			    AND a.id > COALESCE((SELECT max(o.id) FROM audit_log o
			          WHERE o.entity='flatrate' AND o.entity_id=$1
			            AND o.changes->'period'->>'new'=$2 AND o.changes->'paid'->>'new'='false'), 0)
			  ORDER BY a.id DESC LIMIT 1`, c.refID, c.key).Scan(&on, &by)
		return on, by, err
	}
	// Nebenkosten keep no timestamp per period: only a mark since the last time the
	// period, or the whole charge, was set back to open.
	err = tx.QueryRow(ctx,
		`SELECT COALESCE((a.changes->'marked_on'->>'new')::date, a.created_at::date), a.user_id
		   FROM audit_log a
		  WHERE a.entity='recurring_charge' AND a.entity_id=$1
		    AND a.changes->'period'->>'new'=$2 AND a.changes->'paid'->>'new'='true'
		    AND a.id > COALESCE((SELECT max(o.id) FROM audit_log o
		          WHERE o.entity='recurring_charge' AND o.entity_id=$1
		            AND (o.summary='recurring marked open'
		                 OR (o.changes->'period'->>'new'=$2 AND o.changes->'paid'->>'new'='false'))), 0)
		  ORDER BY a.id DESC LIMIT 1`, c.refID, c.key).Scan(&on, &by)
	return on, by, err
}
