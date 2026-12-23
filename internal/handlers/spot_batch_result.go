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

	"github.com/preining/parkrr/internal/auth"
)

// batchOpRe: the name a client gives a spot batch: the batch_epoch of the hall as it last
// heard it, and 16 random bytes in hex. The epoch is part of the name, so that a name that was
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
// label, with the user whose batch it was: a name counts for its user only. The caller holds the hall lock. A row stays until RetireSpotBatches can remove it
// without a repeat being carried out as a new batch.
func storeSpotBatch(ctx context.Context, tx pgx.Tx, hallID, userID int64, op string, res spotBatchResult) error {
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
	_, err = tx.Exec(ctx, `INSERT INTO hall_spot_batches (hall_id, op, versions, placed, user_id) VALUES ($1,$2,$3,$4,NULLIF($5::bigint,0))`, hallID, op, versions, places, userID)
	return err
}

// errSpotBatchCancelled: a request of the same user in this hall was settled as not carried out
// since the client loaded its plan. It may have been this one.
var errSpotBatchCancelled = &spotConflict{status: http.StatusConflict, code: "cancelled", msg: "the plan is no longer current, load it again"}

// batchEpochClock is the time in microseconds, in SQL. A raised epoch is above it, and so above
// any that an open page has heard, also after an older backup was restored.
const batchEpochClock = `(extract(epoch FROM clock_timestamp()) * 1000000)::bigint`

// batchEpochRaised is the hall's own epoch after the present one, in SQL for an UPDATE of halls:
// above that of each of its users as well.
const batchEpochRaised = `GREATEST(batch_epoch, (SELECT max(e.epoch) FROM hall_user_epochs e WHERE e.hall_id = halls.id), ` + batchEpochClock + `) + 1`

// batchEpochFor is the epoch that counts for a user in a hall, in SQL for a query of halls h:
// the hall's own, or a higher one from a cancellation of theirs. param holds the user's id.
func batchEpochFor(param string) string {
	return `GREATEST(h.batch_epoch, (SELECT e.epoch FROM hall_user_epochs e WHERE e.hall_id = h.id AND e.user_id = ` + param + `))`
}

// batchUserID is the id of the signed-in user, 0 without one.
func batchUserID(r *http.Request) int64 {
	if u, ok := auth.UserFrom(r.Context()); ok && u != nil {
		return u.ID
	}
	return 0
}

// batchSeqNow is the highest number a result of a hall has had so far, in SQL for a query of
// halls h: every batch carried out there later gets a higher one. After a restore the numbers
// begin lower again, so one only counts together with the epoch it was heard with: a restore
// raises that (EndSessionsAfterRestore), and refuses every name from before.
const batchSeqNow = `GREATEST(h.batches_removed, (SELECT max(b.seq) FROM hall_spot_batches b WHERE b.hall_id = h.id))`

// checkBatchEpoch refuses a named batch from before the epoch of its user in this hall was last
// raised. Every plan carries the epoch and every name of a batch begins with it, so whatever was
// named before is refused, however late it arrives. A cancellation (SettleSpotBatch) raises it
// for the user who cancels, instead of keeping the name of a batch the server has never seen;
// what others have prepared in the hall stays valid. The clean-up
// (RetireSpotBatches) raises the hall's own, for everybody, before it forgets a batch that was
// carried out, and a restore for what it does not know. A batch from an older plan is refused
// with that, once: the plan loaded then has the new epoch. An epoch no plan can have carried is
// a 400: it would outlive all that. The caller holds the hall lock.
func checkBatchEpoch(ctx context.Context, tx pgx.Tx, hallID, userID, epoch int64) error {
	var now, latest int64
	if err := tx.QueryRow(ctx, `SELECT `+batchEpochFor("$2")+`, GREATEST(`+batchEpochFor("$2")+`, `+batchEpochClock+`) FROM halls h WHERE h.id=$1`,
		hallID, userID).Scan(&now, &latest); err != nil {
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
// only goes once the hall's own epoch is above the one in its name: a repeat is refused then,
// whoever sends it (checkBatchEpoch), instead of being carried out again. Nothing else raises
// that one but a restore, so it is raised here, at most once per retention time. That refuses what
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
		if _, err := tx.Exec(ctx, `UPDATE halls SET batch_epoch = `+batchEpochRaised+`
			 WHERE id = ANY($1) AND batch_epoch < (extract(epoch FROM now() - `+spotBatchRetention+`) * 1000000)::bigint
			   AND (NOT EXISTS (SELECT 1 FROM hall_spot_batches b WHERE b.hall_id = halls.id AND b.created_at > now() - interval '12 hours')
			        OR EXISTS (SELECT 1 FROM hall_spot_batches b WHERE b.hall_id = halls.id AND b.created_at < now() - `+spotBatchRetention+` - interval '30 days'))`, halls); err != nil {
			return err
		}
		// A name without an epoch (from before there was one) is not accepted any more at all.
		// The hall remembers how far its results are gone (SettleSpotBatch).
		return tx.QueryRow(ctx, `WITH gone AS (
			DELETE FROM hall_spot_batches b USING halls h
			 WHERE h.id = ANY($1) AND h.id = b.hall_id AND b.created_at < now() - `+spotBatchRetention+`
			   AND CASE WHEN b.op ~ '^[0-9]{1,18}-' THEN split_part(b.op, '-', 1)::bigint < h.batch_epoch ELSE true END
			RETURNING b.hall_id, b.seq),
		 noted AS (
			UPDATE halls h SET batches_removed = GREATEST(h.batches_removed, g.seq)
			  FROM (SELECT hall_id, max(seq) AS seq FROM gone GROUP BY hall_id) g WHERE h.id = g.hall_id)
		 SELECT count(*) FROM gone`, halls).Scan(&removed)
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

// storedSpotBatch reads what the named batch of this user wrote; false when there is none. A
// batch of another user by that name is none either, and nothing tells the two apart: a name is
// no secret, it stands in request logs. The caller holds the hall lock.
func storedSpotBatch(ctx context.Context, tx pgx.Tx, hallID, userID int64, op string) (spotBatchResult, bool, error) {
	res := spotBatchResult{placed: []placedVehicle{}, versions: map[string]time.Time{}}
	var versions, placed []byte
	err := tx.QueryRow(ctx, `SELECT versions, placed FROM hall_spot_batches
		 WHERE hall_id=$1 AND op=$2 AND user_id IS NOT DISTINCT FROM NULLIF($3::bigint,0)`, hallID, op, userID).Scan(&versions, &placed)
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

// undoneBatchConflict refuses to take back a batch this hall did not carry out for this user. A page left open
// while an older backup was restored still offers that: the vehicle may have left the same spot
// in the backup as well, but on another occasion. The caller holds the hall lock.
func undoneBatchConflict(ctx context.Context, tx pgx.Tx, hallID, userID int64, op string) error {
	_, known, err := storedSpotBatch(ctx, tx, hallID, userID, op)
	if err == nil && !known {
		return changedConflict("the change to take back is not known here")
	}
	return err
}

// errOtherUser: the page that sends or settles a named batch was loaded by another account than the
// one signed in by now in the same browser.
var errOtherUser = &spotConflict{status: http.StatusConflict, code: "other_user", msg: "another account is signed in by now"}

// SettleSpotBatch answers POST /api/halls/{id}/spots/batches/{op}/settle, for a client whose
// batch got no answer: what the batch wrote, or done=false, and then for good. A batch not
// carried out so far is cancelled, so that it is refused should this user's request still arrive
// (checkBatchEpoch); batch_epoch is what the client puts into names from then on. Only names of
// this user are refused by that, not what others have prepared in the hall. So user_id says whose
// request it was: with another account signed in by now in the same browser, the answer could not
// be final, and there is none. One that is
// running holds the hall lock and is waited for. Asked again, the answer is the same as long as
// the result is kept (RetireSpotBatches), and the epoch is not raised again: a name with an
// older one is refused already. unknown=true with it: the result may have been removed since.
// That needs two things. The hall's own epoch is above the one in the name, or RetireSpotBatches
// would have kept it. And a number above after_seq was removed: that is the one the client had
// heard with this epoch (batch_seq) when it sent the batch, so a result of that has a higher one.
func (h *Handler) SettleSpotBatch(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	op := r.PathValue("op")
	epoch, named := batchOpEpoch(op)
	if !ok || !named {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	userID := batchUserID(r)
	if userID == 0 {
		writeError(w, http.StatusUnauthorized, "authentication required")
		return
	}
	var req struct {
		UserID   int64 `json:"user_id"`
		AfterSeq int64 `json:"after_seq"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.UserID != userID {
		errOtherUser.write(w)
		return
	}
	ctx := r.Context()
	var res spotBatchResult
	var seq int64
	done, found, unknown := false, false, false
	err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		var err error
		if _, found, err = lockHallPlacements(ctx, tx, hallID); err != nil || !found {
			return err
		}
		if res, done, err = storedSpotBatch(ctx, tx, hallID, userID, op); err != nil || done {
			return err
		}
		sql := `INSERT INTO hall_user_epochs AS u (hall_id, user_id, epoch)
			SELECT h.id, $2, GREATEST(` + batchEpochFor("$2") + `, ` + batchEpochClock + `) + 1 FROM halls h WHERE h.id=$1
			ON CONFLICT (hall_id, user_id) DO UPDATE SET epoch = EXCLUDED.epoch RETURNING u.epoch`
		if err := checkBatchEpoch(ctx, tx, hallID, userID, epoch); errors.Is(err, errSpotBatchCancelled) {
			sql = `SELECT ` + batchEpochFor("$2") + ` FROM halls h WHERE h.id=$1`
		} else if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT h.batch_epoch > $2 AND h.batches_removed > $3, `+batchSeqNow+` FROM halls h WHERE h.id=$1`,
			hallID, epoch, req.AfterSeq).Scan(&unknown, &seq); err != nil {
			return err
		}
		return tx.QueryRow(ctx, sql, hallID, userID).Scan(&epoch)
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
		writeJSON(w, http.StatusOK, map[string]any{"done": false, "unknown": unknown, "batch_epoch": epoch, "batch_seq": seq})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"done": true, "placed": res.placed, "versions": res.versions})
}
