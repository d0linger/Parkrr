package handlers

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

type prepaidPeriod struct {
	personID, refID   int64
	kind, key, person string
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
	return h.bookPrepaidPeriods(ctx, 0)
}

// bookPrepaidPeriods is BookPrepaidPeriods for the periods of one calendar year, or for
// all with year 0.
func (h *Handler) bookPrepaidPeriods(ctx context.Context, year int) (booked, skipped int, err error) {
	candidates, err := prepaidCandidates(ctx, h.Pool, year)
	if err != nil {
		return 0, 0, err
	}
	var failed []error
	for _, c := range candidates {
		var ok bool
		err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) (err error) {
			ok, err = h.bookPrepaidPeriodTx(ctx, tx, c)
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

// bookPrepaidYear books at once what the hourly run would book into the given year, and
// returns how many payments that were. What fails is logged and left to the hourly run.
func (h *Handler) bookPrepaidYear(ctx context.Context, year int) int {
	booked, _, err := h.bookPrepaidPeriods(ctx, year)
	if err != nil {
		slog.Warn("prepaid period booking failed", "tax_year", year, "err", err)
	}
	return booked
}

// prepaidDue reports whether a payment of the given year is due and not booked, for whatever
// reason, or whether that cannot be told.
func (h *Handler) prepaidDue(ctx context.Context, year int) bool {
	open, err := h.openPrepaidPeriods(ctx, h.Pool, year)
	if err != nil {
		slog.Warn("prepaid periods not checked", "tax_year", year, "err", err)
	}
	return err != nil || slices.ContainsFunc(open, func(p openPrepaidPeriod) bool { return !p.Running })
}

// fullMarks are the periods marked paid in full, with or without a payment.
const fullMarks = `(SELECT f.person_id, f.id AS ref_id, 'agreement' AS kind, 'flatrate' AS entity, pp.period_key AS key
		           FROM flat_rate_period_payments pp JOIN flat_rate_periods f ON f.id = pp.period_id
		          WHERE pp.amount IS NULL
		          UNION ALL
		         SELECT rc.person_id, rc.id, 'recurring', 'recurring_charge', k.key
		           FROM recurring_charges rc CROSS JOIN LATERAL unnest(rc.paid_periods) AS k(key)) AS c`

// prepaidCandidates returns the periods marked paid in full that have no payment, not
// even a reversed one: those of one calendar year, or all with year 0. Flags without any
// mark on record are left out here at once, since markedPaidAt has to search the audit
// trail for each candidate and old databases hold thousands of them. In another order
// each time: periods that stay candidates (closed tax years) must not take the time of a
// run that is cut short from the same ones.
func prepaidCandidates(ctx context.Context, q dbQuerier, year int) ([]prepaidPeriod, error) {
	rows, err := q.Query(ctx,
		`SELECT c.person_id, c.ref_id, c.kind, c.key, trim(per.first_name || ' ' || per.last_name)
		   FROM `+fullMarks+`
		   JOIN persons per ON per.id = c.person_id
		  WHERE ($1::int = 0 OR left(c.key, 4) = $1::int::text)
		    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.settles_kind = c.kind AND p.settles_ref = c.ref_id AND p.settles_period = c.key)
		    AND (c.entity, c.ref_id, c.key) IN (SELECT a.entity, a.entity_id, a.changes->'period'->>'new' FROM audit_log a
		          WHERE a.entity IN ('flatrate','recurring_charge') AND a.changes->'paid'->>'new' = 'true')
		  ORDER BY random()`, year)
	if err != nil {
		return nil, err
	}
	return scanPrepaidPeriods(rows)
}

func scanPrepaidPeriods(rows pgx.Rows) ([]prepaidPeriod, error) {
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (c prepaidPeriod, err error) {
		err = row.Scan(&c.personID, &c.refID, &c.kind, &c.key, &c.person)
		return c, err
	})
}

// openPrepaidPeriod is a period paid in advance whose payment is not in the books yet.
type openPrepaidPeriod struct {
	Key      string    `json:"key"` // names the entry when the year is closed (LockTaxYear), with the day and the amount shown
	PersonID int64     `json:"person_id"`
	Person   string    `json:"person"`
	Kind     string    `json:"kind"`
	Period   string    `json:"period"`
	MarkedOn time.Time `json:"marked_on"`
	Amount   float64   `json:"amount"`  // what the period costs when it is over, as things stand now
	Running  bool      `json:"running"` // else over: the next run books it, unless the year is closed
}

// openPrepaidPeriods lists the payments BookPrepaidPeriods has yet to book into the given
// year. The day of the mark lies within its period, so the period's key names the year.
// It locks nothing: LockTaxYear asks while it holds the lock of the year. Which periods are
// over is decided at the end, by one look at the clock: one may end while the list is read.
func (h *Handler) openPrepaidPeriods(ctx context.Context, q dbQuerier, year int) ([]openPrepaidPeriod, error) {
	candidates, err := prepaidCandidates(ctx, q, year)
	if err != nil {
		return nil, err
	}
	open, terms := []openPrepaidPeriod{}, []models.FlatRatePeriod{}
	for _, c := range candidates {
		p, entry, err := waitingPrepaid(ctx, q, c)
		if err != nil {
			return nil, err
		}
		if entry != nil {
			open, terms = append(open, *entry), append(terms, p)
		}
	}
	now := h.now()
	for i, p := range terms {
		_, over := periodPaymentAmount(p, open[i].Period, nil, now)
		open[i].Running = !over
	}
	slices.SortFunc(open, func(a, b openPrepaidPeriod) int {
		return cmp.Or(strings.Compare(a.Period, b.Period), strings.Compare(a.Person, b.Person), strings.Compare(a.Key, b.Key))
	})
	return open, nil
}

// waitingPrepaid returns the entry of a period whose payment has yet to be booked, or nil if
// there is none to book, and the terms p that say whether it still runs. That there is no
// payment yet is for the caller to know.
func waitingPrepaid(ctx context.Context, q rowQuerier, c prepaidPeriod) (p models.FlatRatePeriod, entry *openPrepaidPeriod, err error) {
	p, partial, paid, err := periodMark(ctx, q, c)
	if err != nil || !paid || partial != nil {
		return p, nil, err
	}
	amount, _ := periodPaymentAmount(p, c.key, nil, periodKeyEnd(c.key))
	if amount < 0.005 {
		return p, nil, nil
	}
	markedOn, _, waits, err := prepaidUnbooked(ctx, q, c, p)
	if err != nil || !waits {
		return p, nil, err
	}
	return p, &openPrepaidPeriod{
		Key:      fmt.Sprintf("%s:%s:%.2f", lockKey(c.kind, c.refID, c.key), markedOn.Format(dateLayout), amount),
		PersonID: c.personID, Person: c.person, Kind: c.kind, Period: c.key, MarkedOn: markedOn, Amount: amount,
	}, nil
}

// protectPrepaidMarksTx refuses to clear or replace a mark whose payment has yet to be booked
// if its period is over or its tax year is closed. Once the period is over, the mark stands
// for money that came in, and a booked payment cannot be taken back either. Until it is booked,
// by the hourly run or when a closed year is opened, nothing but the mark says so. A closed
// year has named what it lacks, and a mark that is gone cannot be set again there. Sharing the
// lock of the year, as a booking does, also keeps LockTaxYear from counting on a mark that is
// about to go. Without periods it looks at every mark of the position; the kind "person" stands
// for all positions of that person. The caller holds the person lock and knows that no payment
// exists.
func protectPrepaidMarksTx(ctx context.Context, tx pgx.Tx, now time.Time, kind string, refID int64, periods ...string) error {
	rows, err := tx.Query(ctx, `SELECT c.person_id, c.ref_id, c.kind, c.key, '' FROM `+fullMarks+`
		WHERE (c.kind=$1 AND c.ref_id=$2 OR $1='person' AND c.person_id=$2)
		  AND ($3::text[] IS NULL OR c.key=ANY($3)) ORDER BY c.key`, kind, refID, periods)
	if err != nil {
		return err
	}
	marks, err := scanPrepaidPeriods(rows)
	if err != nil {
		return err
	}
	for _, c := range marks {
		p, waits, err := waitingPrepaid(ctx, tx, c)
		if err != nil {
			return err
		}
		if waits == nil {
			continue
		}
		if _, over := periodPaymentAmount(p, c.key, nil, now); over {
			return &settlementConflictError{"Die Periode " + c.key + " ist vorbei. Ihre im Voraus erfasste Zahlung lässt sich nicht mehr zurücknehmen oder ersetzen; bei offenem Steuerjahr wird sie automatisch gebucht."}
		}
		if err := protectReceiptTx(ctx, tx, c.kind, c.key, waits.MarkedOn); err != nil {
			return err
		}
	}
	return nil
}

// bookPrepaidPeriodTx decides and books one candidate under the person lock that
// invoices and paid toggles take; everything is read again after acquiring it, the
// clock included: the period may have ended during the wait.
func (h *Handler) bookPrepaidPeriodTx(ctx context.Context, tx pgx.Tx, c prepaidPeriod) (bool, error) {
	if err := lockInvoicePersonTx(ctx, tx, c.personID); err != nil {
		return false, err
	}
	p, partial, stillPaid, err := periodMarkTx(ctx, tx, c)
	if err != nil || !stillPaid || partial != nil {
		return false, err
	}
	amount, complete := periodPaymentAmount(p, c.key, nil, h.now())
	if !complete || amount < 0.005 {
		return false, nil
	}
	var hasPayment bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM payments WHERE settles_kind=$1 AND settles_ref=$2 AND settles_period=$3)`,
		c.kind, c.refID, c.key).Scan(&hasPayment); err != nil || hasPayment {
		return false, err
	}
	markedOn, markedBy, waits, err := prepaidUnbooked(ctx, tx, c, p)
	if err != nil || !waits {
		return false, err
	}
	if err := protectReceiptTx(ctx, tx, c.kind, c.key, markedOn); err != nil {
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

// prepaidUnbooked reports whether the period, marked paid in full under the terms p, is
// money from its marked day that belongs into the books: marked while it was running and
// not billed by an invoice instead. That there is no payment yet is for the caller to know.
func prepaidUnbooked(ctx context.Context, q rowQuerier, c prepaidPeriod, p models.FlatRatePeriod) (on time.Time, by *int64, yes bool, err error) {
	if invoiced, err := periodInvoicedTx(ctx, q, c.kind, c.refID, c.key); err != nil || invoiced {
		return on, nil, false, err
	}
	on, by, prepaid, err := markedWhileRunning(ctx, q, c, p)
	if err != nil || !prepaid {
		return on, nil, false, err
	}
	// Marked before the period began, under terms changed since: no evidence of money.
	return on, by, slices.Contains(p.ElapsedPeriodKeys(on), c.key), nil
}

// periodMarkTx is periodMark for a decision that is about to be written: it keeps the
// source row until the transaction ends. The caller holds the person lock.
func periodMarkTx(ctx context.Context, tx pgx.Tx, c prepaidPeriod) (p models.FlatRatePeriod, partial *float64, paid bool, err error) {
	lock := `SELECT 1 FROM flat_rate_periods WHERE id=$1 FOR UPDATE`
	if c.kind == "recurring" {
		lock = `SELECT 1 FROM recurring_charges WHERE id=$1 FOR UPDATE`
	}
	if _, err := tx.Exec(ctx, lock, c.refID); err != nil {
		return p, nil, false, err
	}
	return periodMark(ctx, tx, c)
}

// periodMark loads the billing view of the period's source row and its paid mark as they
// are now. A partial payment has its amount, a period paid in full has none.
func periodMark(ctx context.Context, q rowQuerier, c prepaidPeriod) (p models.FlatRatePeriod, partial *float64, paid bool, err error) {
	if c.kind == "recurring" {
		rc, err := scanRecurring(q.QueryRow(ctx, recurringSelect+` WHERE rc.id=$1 AND rc.person_id=$2`, c.refID, c.personID))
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
	err = q.QueryRow(ctx,
		`SELECT f.id, f.person_id, f.amount, f.period, f.start_date, f.end_date, pp.amount
		   FROM flat_rate_periods f JOIN flat_rate_period_payments pp ON pp.period_id=f.id
		  WHERE f.id=$1 AND f.person_id=$2 AND pp.period_key=$3`, c.refID, c.personID, c.key).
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
func markedWhileRunning(ctx context.Context, q rowQuerier, c prepaidPeriod, p models.FlatRatePeriod) (on time.Time, by *int64, yes bool, err error) {
	on, by, err = markedPaidAt(ctx, q, c)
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
func markedPaidAt(ctx context.Context, q rowQuerier, c prepaidPeriod) (on time.Time, by *int64, err error) {
	if c.kind == "agreement" {
		// Not before its flag: that one may come from the old master switch, long after
		// a mark that no longer counts. The entry of the transaction that wrote the flag
		// has the flag's time; from its id on, marks count. Their own time does not tell:
		// a request may have begun first and got the lock later. Without such an entry
		// only the time is left.
		err = q.QueryRow(ctx,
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
	err = q.QueryRow(ctx,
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
