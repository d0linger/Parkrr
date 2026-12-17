package handlers

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Hallenansicht and layout editor: placing and moving a Gefährt as ONE
// transaction each, and the layout draft.
//
// The old planner places in two requests (create the spot, then link the
// vehicle) and rolls the spot back from the browser when the second fails. A
// lost connection between the two left an empty spot behind. Here the server
// does both or neither.

type placementRequest struct {
	VehicleID int64           `json:"vehicle_id"`
	Geometry  json.RawMessage `json:"geometry"`
}

// spotLabelFor is the hall-unique label of a placement: the vehicle's display
// label plus its id, as the old planner writes it.
func spotLabelFor(label string, vehicleID int64) string {
	r := []rune(label)
	if len(r) > 70 {
		r = r[:70]
	}
	return string(r) + " #" + strconv.FormatInt(vehicleID, 10)
}

// PlaceVehicle puts an unplaced Gefährt on a hall floor: POST /api/halls/{id}/placements.
// It refuses an archived vehicle and one that already stands somewhere.
func (h *Handler) PlaceVehicle(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req placementRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.VehicleID <= 0 {
		writeError(w, http.StatusBadRequest, "vehicle_id is required")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var label string
	var archived bool
	var spotID *int64
	err = tx.QueryRow(ctx,
		`SELECT COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'), v.archived, v.spot_id
		   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE v.id = $1 FOR UPDATE OF v`, req.VehicleID).Scan(&label, &archived, &spotID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "vehicle not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	if archived {
		writeError(w, http.StatusConflict, "an archived vehicle cannot be placed")
		return
	}
	if spotID != nil {
		writeError(w, http.StatusConflict, "this vehicle already stands on a spot")
		return
	}
	spotLabel := spotLabelFor(label, req.VehicleID)
	var newID int64
	err = tx.QueryRow(ctx,
		`INSERT INTO spots (hall_id, label, geometry) VALUES ($1,$2,$3) RETURNING id`,
		hallID, spotLabel, geom).Scan(&newID)
	if err != nil {
		switch {
		case isForeignKeyViolation(err):
			writeError(w, http.StatusNotFound, "hall not found")
		case isUniqueViolation(err):
			writeError(w, http.StatusConflict, "a spot with that label already exists in this hall")
		default:
			writeError(w, http.StatusInternalServerError, "could not place vehicle")
		}
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id=$1, updated_at=now() WHERE id=$2`, newID, req.VehicleID); err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	if err := h.auditChangeTx(ctx, tx, r, "create", "spot", newID, "placed vehicle on spot "+spotLabel,
		map[string]any{"hall_id": hallID, "vehicle_id": req.VehicleID, "label": spotLabel}); err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": newID, "label": spotLabel, "hall_id": hallID})
}

type moveRequest struct {
	HallID   int64           `json:"hall_id"`
	Geometry json.RawMessage `json:"geometry"`
}

// MoveSpot changes where a placement stands: POST /api/spots/{id}/move.
//
// Within the hall only the geometry changes. Into another hall the placement
// becomes a NEW spot there and the old one is removed, so the occupancy history
// (a trigger on vehicles.spot_id) closes the stay in the old hall and opens one
// in the new hall instead of rewriting the past.
func (h *Handler) MoveSpot(w http.ResponseWriter, r *http.Request) {
	spotID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req moveRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var fromHall int64
	var label string
	if err := tx.QueryRow(ctx, `SELECT hall_id, label FROM spots WHERE id=$1 FOR UPDATE`, spotID).Scan(&fromHall, &label); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "spot not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	toHall := req.HallID
	if toHall <= 0 {
		toHall = fromHall
	}
	resultID := spotID
	if toHall == fromHall {
		if _, err := tx.Exec(ctx, `UPDATE spots SET geometry=$1, updated_at=now() WHERE id=$2`, geom, spotID); err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
	} else {
		var vehicleID *int64
		if err := tx.QueryRow(ctx, `SELECT id FROM vehicles WHERE spot_id=$1 FOR UPDATE`, spotID).Scan(&vehicleID); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
		err := tx.QueryRow(ctx,
			`INSERT INTO spots (hall_id, label, geometry) VALUES ($1,$2,$3) RETURNING id`, toHall, label, geom).Scan(&resultID)
		if err != nil {
			switch {
			case isForeignKeyViolation(err):
				writeError(w, http.StatusNotFound, "hall not found")
			case isUniqueViolation(err):
				writeError(w, http.StatusConflict, "a spot with that label already exists in the target hall")
			default:
				writeError(w, http.StatusInternalServerError, "could not move spot")
			}
			return
		}
		if vehicleID != nil {
			// Free first: uq_vehicles_spot allows one vehicle per spot, and the history
			// trigger records the end of the old stay and the start of the new one.
			if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id=$1, updated_at=now() WHERE id=$2`, resultID, *vehicleID); err != nil {
				writeError(w, http.StatusInternalServerError, "could not move spot")
				return
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM spots WHERE id=$1`, spotID); err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "spot", resultID, "moved spot "+label,
		diffFields(map[string]any{"hall_id": fromHall, "spot_id": spotID}, map[string]any{"hall_id": toHall, "spot_id": resultID})); err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": resultID, "hall_id": toHall})
}

// --- layout draft ---

// hallDraftInfo says who holds the draft of a hall, without its geometry.
type hallDraftInfo struct {
	ByID    int64     `json:"by_id"`
	ByName  string    `json:"by_name"`
	At      time.Time `json:"at"`
	BaseRev int       `json:"base_rev"`
}

// GetHallDraft returns the draft geometry of a hall: GET /api/halls/{id}/draft.
// Without a draft the geometry is null.
func (h *Handler) GetHallDraft(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var geom []byte
	var info hallDraftInfo
	var by *int64
	var at *time.Time
	var base *int
	var rev int
	err := h.Pool.QueryRow(r.Context(),
		`SELECT draft_geometry, draft_by, draft_by_name, draft_at, draft_base_rev, rev FROM halls WHERE id=$1`, id,
	).Scan(&geom, &by, &info.ByName, &at, &base, &rev)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if geom == nil {
		// No draft is the normal case, not an error: the editor asks on every open.
		writeJSON(w, http.StatusOK, map[string]any{"geometry": nil, "rev": rev})
		return
	}
	if by != nil {
		info.ByID = *by
	}
	if at != nil {
		info.At = *at
	}
	if base != nil {
		info.BaseRev = *base
	}
	writeJSON(w, http.StatusOK, map[string]any{"geometry": json.RawMessage(geom), "draft": info, "rev": rev})
}

type draftRequest struct {
	Geometry json.RawMessage `json:"geometry"`
	BaseRev  int             `json:"base_rev"`
	// Take: replace a draft another user holds. Without it that draft is kept and
	// the request answered with 409.
	Take bool `json:"take"`
}

// SaveHallDraft stores the editor's working copy: PUT /api/halls/{id}/draft.
// It never touches the live geometry. The draft belongs to whoever started it;
// another user gets 409 and the holder's name unless they explicitly take over.
func (h *Handler) SaveHallDraft(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req draftRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	actorID, actorName := actorFrom(r)
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var holder *int64
	var holderName string
	var has bool
	err = tx.QueryRow(ctx, `SELECT draft_geometry IS NOT NULL, draft_by, draft_by_name FROM halls WHERE id=$1 FOR UPDATE`, id).Scan(&has, &holder, &holderName)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	foreign := has && holder != nil && *holder != actorID
	if foreign && !req.Take {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "another user holds the draft of this hall", "by_name": holderName})
		return
	}
	// base_rev names the live layout the editor had loaded when it wrote this. An
	// editor that stays open keeps sending the revision it started from; one that
	// was reopened after the live layout changed asked its user first.
	if _, err := tx.Exec(ctx,
		`UPDATE halls SET draft_geometry=$1, draft_by=$2, draft_by_name=$3, draft_at=now(), draft_base_rev=$4
		  WHERE id=$5`, geom, actorID, actorName, req.BaseRev, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	// Only the start and a takeover are worth a trail entry; the autosaves in
	// between change nothing anyone else sees.
	if !has || foreign {
		summary := "started layout draft"
		if foreign {
			summary = "took over layout draft from " + holderName
		}
		if err := h.auditChangeTx(ctx, tx, r, "update", "hall", id, summary, map[string]any{"base_rev": req.BaseRev}); err != nil {
			writeError(w, http.StatusInternalServerError, "could not save draft")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DiscardHallDraft throws the draft away: DELETE /api/halls/{id}/draft.
func (h *Handler) DiscardHallDraft(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var had bool
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT draft_geometry IS NOT NULL AS had FROM halls WHERE id=$1)
		 UPDATE halls SET draft_geometry=NULL, draft_by=NULL, draft_by_name='', draft_at=NULL, draft_base_rev=NULL
		  WHERE id=$1 RETURNING (SELECT had FROM prev)`, id).Scan(&had)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not discard draft")
		return
	}
	if had {
		h.auditChange(r, "update", "hall", id, "discarded layout draft", nil)
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type applyDraftRequest struct {
	// Geometry is what the editor shows right now; it replaces the stored draft so
	// that "Übernehmen" publishes exactly what was checked on screen.
	Geometry json.RawMessage `json:"geometry"`
	Rev      int             `json:"rev"`
}

// ApplyHallDraft publishes the draft as the live layout: POST /api/halls/{id}/draft/apply.
// rev must be the live revision the editor last saw; otherwise the layout changed
// in the meantime and the request is answered with 409 and the current revision.
func (h *Handler) ApplyHallDraft(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req applyDraftRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok || string(geom) == "{}" {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var rev int
	var name string
	var prevGeom []byte
	if err := tx.QueryRow(ctx, `SELECT rev, name, geometry FROM halls WHERE id=$1 FOR UPDATE`, id).Scan(&rev, &name, &prevGeom); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	if rev != req.Rev {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "the hall layout was changed in the meantime", "rev": rev})
		return
	}
	if _, err := tx.Exec(ctx,
		`UPDATE halls SET geometry=$1, rev=rev+1, updated_at=now(),
		        draft_geometry=NULL, draft_by=NULL, draft_by_name='', draft_at=NULL, draft_base_rev=NULL
		  WHERE id=$2`, geom, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	type hallAudit struct {
		FloorPlanOf string `json:"floor_plan"`
		Rev         int    `json:"rev"`
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "hall", id, "applied layout draft to hall "+name,
		diffFields(hallAudit{FloorPlanOf: blobState(prevGeom), Rev: rev}, hallAudit{FloorPlanOf: blobState(geom), Rev: rev + 1})); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rev": rev + 1})
}
