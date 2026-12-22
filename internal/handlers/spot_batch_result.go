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
// request that arrives late would be carried out as a new one, and a batch that was
// carried out would be reported as not.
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

// maxCancelledBatches: how many cancellations a hall keeps, the newest. Unlike a batch that
// was carried out, one can be asked for without anything having been written, so their number
// has to have an end. A request still on its way while a thousand later ones of the same hall
// were cancelled does not exist.
const maxCancelledBatches = 1000

// cancelSpotBatch notes that the batch of that name must not be carried out any more. The
// caller holds the hall lock.
func cancelSpotBatch(ctx context.Context, tx pgx.Tx, hallID int64, op string) error {
	if _, err := tx.Exec(ctx, `INSERT INTO hall_spot_batches (hall_id, op, versions, placed, cancelled, created_at) VALUES ($1,$2,'{}','[]',true,clock_timestamp())`, hallID, op); err != nil {
		return err
	}
	_, err := tx.Exec(ctx,
		`DELETE FROM hall_spot_batches WHERE hall_id=$1 AND cancelled AND op IN (
		   SELECT op FROM hall_spot_batches WHERE hall_id=$1 AND cancelled ORDER BY created_at DESC, op OFFSET $2)`, hallID, maxCancelledBatches)
	return err
}

// errSpotBatchCancelled: the batch of that name was settled as not carried out.
var errSpotBatchCancelled = &spotConflict{status: http.StatusConflict, code: "cancelled", msg: "the request was cancelled before it arrived"}

// storedSpotBatch reads what the named batch wrote; false when it was not carried out,
// errSpotBatchCancelled when it never may be. The caller holds the hall lock.
func storedSpotBatch(ctx context.Context, tx pgx.Tx, hallID int64, op string) (spotBatchResult, bool, error) {
	res := spotBatchResult{placed: []placedVehicle{}, versions: map[string]time.Time{}}
	var versions, placed []byte
	var cancelled bool
	err := tx.QueryRow(ctx, `SELECT versions, placed, cancelled FROM hall_spot_batches WHERE hall_id=$1 AND op=$2`, hallID, op).Scan(&versions, &placed, &cancelled)
	if errors.Is(err, pgx.ErrNoRows) {
		return res, false, nil
	}
	if err == nil && cancelled {
		return res, false, errSpotBatchCancelled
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
// carried out so far is cancelled, so that it is refused should it still arrive. One that is
// running holds the hall lock and is waited for. Asked again, the answer is the same.
func (h *Handler) SettleSpotBatch(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	op := r.PathValue("op")
	if !ok || !batchOpRe.MatchString(op) {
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
		if res, done, err = storedSpotBatch(ctx, tx, hallID, op); errors.Is(err, errSpotBatchCancelled) {
			return nil
		}
		if err != nil || done {
			return err
		}
		return cancelSpotBatch(ctx, tx, hallID, op)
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
		writeJSON(w, http.StatusOK, map[string]any{"done": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"done": true, "placed": res.placed, "versions": res.versions})
}
