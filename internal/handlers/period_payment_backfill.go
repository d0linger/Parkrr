package handlers

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

// BackfillPeriodPayments books the real Zahlungseingang (payments row) for every
// Pauschale/Nebenkosten sub-period that was settled through the old off-book flag
// before migration 036, so historical settlements also show in the payments list —
// not only ones toggled after the upgrade. It is idempotent (each insert is guarded
// by NOT EXISTS on the (kind, ref, period) identity) and safe to run on every start:
// only still-running whole periods and the standing master "paid" flag stay off-book
// (no final money yet), matching the live toggle path. A reversed period payment is
// left reversed — the guard sees the existing row and skips it. A period marked paid
// while it was running is left to BookPrepaidPeriods, which dates it correctly.
func (h *Handler) BackfillPeriodPayments(ctx context.Context) error {
	now := h.now()
	agByPerson, err := h.loadAllAgreements(ctx, 0)
	if err != nil {
		return err
	}
	for pid, ags := range agByPerson {
		for i := range ags {
			if err := h.backfillAccrualPayments(ctx, pid, "agreement", ags[i].ID, ags[i], now); err != nil {
				return err
			}
		}
	}
	recurByPerson, err := h.loadAllRecurringCharges(ctx, now, 0)
	if err != nil {
		return err
	}
	for pid, rcs := range recurByPerson {
		for i := range rcs {
			if err := h.backfillAccrualPayments(ctx, pid, "recurring", rcs[i].ID, rcs[i].AsPeriod(), now); err != nil {
				return err
			}
		}
	}
	return nil
}

// backfillAccrualPayments books the missing real payments for one accrual's
// explicitly settled sub-periods (whole via PaidPeriods, partial via PaidFixed).
func (h *Handler) backfillAccrualPayments(ctx context.Context, personID int64, kind string, refID int64, p models.FlatRatePeriod, now time.Time) error {
	seen := map[string]bool{}
	record := func(key string, amount *float64) error {
		if seen[key] {
			return nil
		}
		seen[key] = true
		amt, ok := periodPaymentAmount(p, key, amount, now)
		if !ok || amt < 0.005 {
			return nil
		}
		// NOT EXISTS handles the common (single-instance) case and avoids resurrecting
		// a reversed period payment; ON CONFLICT is the concurrency backstop so two
		// simultaneous startups don't error on the uq_payments_settles unique index.
		err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
			if err := lockInvoicePersonTx(ctx, tx, personID); err != nil {
				return err
			}
			var exists bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM payments WHERE settles_kind=$1 AND settles_ref=$2 AND settles_period=$3)`, kind, refID, key).Scan(&exists); err != nil {
				return err
			}
			if exists {
				return nil
			}
			// The app serves requests meanwhile: take the terms and the mark as they are
			// now, under the lock, before deciding whose period it is and what it is worth.
			c := prepaidPeriod{personID: personID, refID: refID, kind: kind, key: key}
			if err := lockPeriodSourceTx(ctx, tx, c); err != nil {
				return err
			}
			cur, partial, paid, err := periodMark(ctx, tx, c)
			if err != nil || !paid {
				return err
			}
			if amt, ok = periodPaymentAmount(cur, key, partial, now); !ok || amt < 0.005 {
				return nil
			}
			if partial == nil {
				if _, _, prepaid, err := markedWhileRunning(ctx, tx, c, cur); err != nil || prepaid {
					return err
				}
			}
			if err := protectCurrentReceiptTx(ctx, tx, kind, key); err != nil {
				return err
			}
			var id int64
			err = tx.QueryRow(ctx,
				`INSERT INTO payments (person_id, amount, method, note, auto, settles_kind, settles_ref, settles_period)
			 SELECT $1,$2,'bar',$3,true,$4,$5,$6
			 WHERE NOT EXISTS (SELECT 1 FROM payments WHERE settles_kind=$4 AND settles_ref=$5 AND settles_period=$6)
			 ON CONFLICT (settles_kind, settles_ref, settles_period) WHERE settles_kind IS NOT NULL DO NOTHING
			 RETURNING id`,
				personID, amt, periodPaymentNote(kind, key), kind, refID, key).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			return auditExec(ctx, tx, 0, "system", "create", "payment", id,
				"Früher als bezahlt markierte Periode nachgebucht: "+periodPaymentNote(kind, key),
				auditSnapshot(map[string]any{"person_id": personID, "amount": amt,
					"settles_kind": kind, "settles_ref": refID, "settles_period": key}))
		})
		var conflict *settlementConflictError
		if errors.As(err, &conflict) {
			slog.Warn("period payment backfill skipped: closed tax year", "kind", kind, "ref_id", refID, "period", key)
			return nil
		}
		return err
	}
	// Partials first so a key that (defensively) appears in both wins as a partial.
	for key, amt := range p.PaidFixed {
		a := amt
		if err := record(key, &a); err != nil {
			return err
		}
	}
	for _, key := range p.PaidPeriods {
		if err := record(key, nil); err != nil {
			return err
		}
	}
	return nil
}
