package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

// batchOpRe: the name a client gives a spot batch, 16 random bytes in hex.
var batchOpRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// storeSpotBatch keeps what a named batch wrote, in its own transaction: whoever finds
// the row knows that the batch was carried out. Only ids and versions are kept, no
// label. The caller holds the hall lock. A row stays as long as its hall: without it a
// repeat would be carried out as a new batch, and one that was carried out be reported as
// not.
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
var errSpotBatchCancelled = &spotConflict{status: http.StatusConflict, code: "cancelled", msg: "a request for this hall was cancelled since the plan was loaded"}

// checkBatchEpoch refuses a named batch that was sent before the hall's last cancellation. A
// cancellation leaves no trace of the batch it is about, which the server has never seen:
// it raises the hall's epoch, which every plan carries and every named batch sends back.
// So whatever was sent before is refused, however late it arrives, and there is nothing to
// keep or to clean up. Another client's batch of an older epoch is refused with it, once:
// the plan it loads then has the new one. The caller holds the hall lock.
func checkBatchEpoch(ctx context.Context, tx pgx.Tx, hallID, epoch int64) error {
	var now int64
	if err := tx.QueryRow(ctx, `SELECT batch_epoch FROM halls WHERE id=$1`, hallID).Scan(&now); err != nil {
		return err
	}
	if epoch < now {
		return errSpotBatchCancelled
	}
	return nil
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

// SettleSpotBatch answers POST /api/halls/{id}/spots/batches/{op}/settle, for a client whose
// batch got no answer: what the batch wrote, or done=false, and then for good. A batch not
// carried out so far is cancelled, so that it is refused should it still arrive
// (checkBatchEpoch); batch_epoch is what the client sends from then on. One that is running
// holds the hall lock and is waited for. Asked again, the answer is the same.
func (h *Handler) SettleSpotBatch(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	op := r.PathValue("op")
	if !ok || !batchOpRe.MatchString(op) {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	ctx := r.Context()
	var res spotBatchResult
	var epoch int64
	done, found := false, false
	err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
		var err error
		if _, found, err = lockHallPlacements(ctx, tx, hallID); err != nil || !found {
			return err
		}
		if res, done, err = storedSpotBatch(ctx, tx, hallID, op); err != nil || done {
			return err
		}
		// The time in microseconds, or one more than the last: after an older backup was
		// restored the new epoch is still above any an open page has heard before.
		return tx.QueryRow(ctx,
			`UPDATE halls SET batch_epoch = GREATEST(batch_epoch + 1, (extract(epoch FROM clock_timestamp()) * 1000000)::bigint)
			  WHERE id=$1 RETURNING batch_epoch`, hallID).Scan(&epoch)
	})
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
