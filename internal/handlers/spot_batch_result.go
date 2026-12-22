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
// label. The caller holds the hall lock. Rows past a week go with the next batch.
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
	if _, err := tx.Exec(ctx, `DELETE FROM hall_spot_batches WHERE hall_id=$1 AND created_at < now() - interval '7 days'`, hallID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO hall_spot_batches (hall_id, op, versions, placed) VALUES ($1,$2,$3,$4)`, hallID, op, versions, places)
	return err
}

// storedSpotBatch reads what the named batch wrote; false when it was not carried out.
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

// SpotBatchResult answers GET /api/halls/{id}/spots/batches/{op}: whether the batch of
// that name was carried out, and what it wrote. For a client whose request got no
// answer; a batch still running is waited for (it holds the hall lock).
func (h *Handler) SpotBatchResult(w http.ResponseWriter, r *http.Request) {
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
		res, done, err = storedSpotBatch(ctx, tx, hallID, op)
		return err
	})
	if err != nil {
		serverError(w, r, "query failed", err)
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
