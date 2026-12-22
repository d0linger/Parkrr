package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// batchOpRe: the name a client gives a spot batch: the hall's batch_epoch as it last heard
// it, and 16 random bytes in hex. The epoch is part of the name, so that a name that was
// refused for its epoch once is refused whenever and however it is sent again.
var batchOpRe = regexp.MustCompile(`^(0|[1-9][0-9]{0,17})-[0-9a-f]{32}$`)

// batchOpEpoch is the epoch in the name of a batch; false for a name that is none.
func batchOpEpoch(op string) (int64, bool) {
	m := batchOpRe.FindStringSubmatch(op)
	if m == nil {
		return 0, false
	}
	epoch, err := strconv.ParseInt(m[1], 10, 64)
	return epoch, err == nil
}

// storeSpotBatch keeps what a named batch wrote, in its own transaction: whoever finds
// the row knows that the batch was carried out. Only ids and versions are kept, no
// label. The caller holds the hall lock. A row stays until RetireSpotBatches can remove it
// without a repeat being carried out as a new batch.
func storeSpotBatch(ctx context.Context, tx pgx.Tx, hallID int64, op string, res spotBatchResult) error {
	placed := make([]placedVehicle, len(res.placed))
	for i, p := range res.placed {
		placed[i] = placedVehicle{VehicleID: p.VehicleID, ID: p.ID, Version: p.Version}
	}
	versions, err := json.Marshal(res.versions)
	if err != nil {
		return err
	}
	places, err := json.Marshal(placed)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO hall_spot_batches (hall_id, op, versions, placed) VALUES ($1,$2,$3,$4)`, hallID, op, versions, places)
	return err
}

// errSpotBatchCancelled: a request of this hall was settled as not carried out since the
// client loaded its plan. It may have been this one.
var errSpotBatchCancelled = &spotConflict{status: http.StatusConflict, code: "cancelled", msg: "the plan is no longer current, load it again"}

// batchEpochClock is the time in microseconds, in SQL. A raised epoch is above it, and so above
// any that an open page has heard, also after an older backup was restored.
const batchEpochClock = `(extract(epoch FROM clock_timestamp()) * 1000000)::bigint`

// batchEpochRaised is the epoch after the present one, in SQL.
const batchEpochRaised = `GREATEST(batch_epoch, ` + batchEpochClock + `) + 1`

// checkBatchEpoch refuses a named batch from before the hall's epoch was last raised. Every
// plan carries the epoch and every name of a batch begins with it, so whatever was named before
// is refused, however late it arrives. A cancellation (SettleSpotBatch) raises it instead of
// keeping the name of a batch the server has never seen, the clean-up (RetireSpotBatches)
// before it forgets one that was carried out, and a restore for what it does not know. Another
// client's batch from an older plan is refused with it, once: the plan it loads then has the
// new epoch. An epoch no plan can have carried is a 400: it would outlive all that. The caller
// holds the hall lock.
func checkBatchEpoch(ctx context.Context, tx pgx.Tx, hallID, epoch int64) error {
	var now, latest int64
	if err := tx.QueryRow(ctx, `SELECT batch_epoch, GREATEST(batch_epoch, `+batchEpochClock+`) FROM halls WHERE id=$1`, hallID).Scan(&now, &latest); err != nil {
		return err
	}
	if epoch > latest {
		return &spotConflict{status: http.StatusBadRequest, msg: "op names an epoch the hall never had"}
	}
	if epoch < now {
		return errSpotBatchCancelled
	}
	return nil
}

// spotBatchRetention is how long the result of a named batch is kept, in SQL: longer than a
// client can sensibly wait for an answer, or a page stay open with an Undo in it.
const spotBatchRetention = `interval '90 days'`

// RetireSpotBatches removes the results past spotBatchRetention and returns how many. A result
// only goes once the hall's epoch is above the one in its name: a repeat is refused then
// (checkBatchEpoch) instead of being carried out again. Without a cancellation the epoch stays
// where it is, so it is raised here, at most once per retention time. That refuses what
// open pages have prepared, once, so it waits until nobody has written such a batch for half a
// day, at most another 30 days. Everything happens in halls locked here, before their rows as
// everywhere else: one in use this moment is left for the next run.
func RetireSpotBatches(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	var removed int64
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id FROM halls h
			 WHERE EXISTS (SELECT 1 FROM hall_spot_batches b WHERE b.hall_id = h.id AND b.created_at < now() - `+spotBatchRetention+`)
			 ORDER BY id FOR UPDATE SKIP LOCKED`)
		if err != nil {
			return err
		}
		halls, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil || len(halls) == 0 {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE halls h SET batch_epoch = `+batchEpochRaised+`
			 WHERE h.id = ANY($1) AND h.batch_epoch < (extract(epoch FROM now() - `+spotBatchRetention+`) * 1000000)::bigint
			   AND (NOT EXISTS (SELECT 1 FROM hall_spot_batches b WHERE b.hall_id = h.id AND b.created_at > now() - interval '12 hours')
			        OR EXISTS (SELECT 1 FROM hall_spot_batches b WHERE b.hall_id = h.id AND b.created_at < now() - `+spotBatchRetention+` - interval '30 days'))`, halls); err != nil {
			return err
		}
		// A name without an epoch (from before there was one) is not accepted any more at all.
		tag, err := tx.Exec(ctx, `DELETE FROM hall_spot_batches b USING halls h
			 WHERE h.id = ANY($1) AND h.id = b.hall_id AND b.created_at < now() - `+spotBatchRetention+`
			   AND CASE WHEN b.op ~ '^[0-9]{1,18}-' THEN split_part(b.op, '-', 1)::bigint < h.batch_epoch ELSE true END`, halls)
		removed = tag.RowsAffected()
		return err
	})
	return removed, err
}

// EndSessionsAfterRestore signs everybody out of a restored database and raises the epoch of
// every hall: a batch from before the restore is refused, whoever sends it and however late.
func (h *Handler) EndSessionsAfterRestore(ctx context.Context) error {
	return pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM sessions`); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE halls SET batch_epoch = `+batchEpochRaised)
		return err
	})
}

// storedSpotBatch reads what the named batch wrote; false when it was not carried out. The
// caller holds the hall lock.
func storedSpotBatch(ctx context.Context, tx pgx.Tx, hallID int64, op string) (spotBatchResult, bool, error) {
	res := spotBatchResult{placed: []placedVehicle{}, versions: map[string]time.Time{}}
	var versions, placed []byte
	err := tx.QueryRow(ctx, `SELECT versions, placed FROM hall_spot_batches WHERE hall_id=$1 AND op=$2`, hallID, op).Scan(&versions, &placed)
	if errors.Is(err, pgx.ErrNoRows) {
		return res, false, nil
	}
	if err != nil {
		return res, false, err
	}
	if err := json.Unmarshal(versions, &res.versions); err != nil {
		return res, false, err
	}
	return res, true, json.Unmarshal(placed, &res.placed)
}

// undoneBatchConflict refuses to take back a batch this hall did not carry out. A page left open
// while an older backup was restored still offers that: the vehicle may have left the same spot
// in the backup as well, but on another occasion. The caller holds the hall lock.
func undoneBatchConflict(ctx context.Context, tx pgx.Tx, hallID int64, op string) error {
	_, known, err := storedSpotBatch(ctx, tx, hallID, op)
	if err == nil && !known {
		return changedConflict("the change to take back is not known here")
	}
	return err
}

// SettleSpotBatch answers POST /api/halls/{id}/spots/batches/{op}/settle, for a client whose
// batch got no answer: what the batch wrote, or done=false, and then for good. A batch not
// carried out so far is cancelled, so that it is refused should it still arrive
// (checkBatchEpoch); batch_epoch is what the client puts into names from then on. One that is
// running holds the hall lock and is waited for. Asked again, the answer is the same as long as
// the result is kept (RetireSpotBatches), and the epoch is not raised again: a name with an
// older one is refused already.
func (h *Handler) SettleSpotBatch(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	op := r.PathValue("op")
	epoch, named := batchOpEpoch(op)
	if !ok || !named {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	ctx := r.Context()
	var res spotBatchResult
	done, found := false, false
	err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		var err error
		if _, found, err = lockHallPlacements(ctx, tx, hallID); err != nil || !found {
			return err
		}
		if res, done, err = storedSpotBatch(ctx, tx, hallID, op); err != nil || done {
			return err
		}
		sql := `UPDATE halls SET batch_epoch = ` + batchEpochRaised + ` WHERE id=$1 RETURNING batch_epoch`
		if err := checkBatchEpoch(ctx, tx, hallID, epoch); errors.Is(err, errSpotBatchCancelled) {
			sql = `SELECT batch_epoch FROM halls WHERE id=$1`
		} else if err != nil {
			return err
		}
		return tx.QueryRow(ctx, sql, hallID).Scan(&epoch)
	})
	var refused *spotConflict
	if errors.As(err, &refused) {
		refused.write(w)
		return
	}
	if err != nil {
		serverError(w, r, "could not settle the request", err)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "hall not found")
		return
	}
	if !done {
		writeJSON(w, http.StatusOK, map[string]any{"done": false, "batch_epoch": epoch})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"done": true, "placed": res.placed, "versions": res.versions})
}
