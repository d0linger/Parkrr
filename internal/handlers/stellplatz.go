package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// Stellplatz-/Hallen-Verwaltung (Garagenplaner) — a purely organizational spatial
// layer (garage → hall → spot) recording WHERE a Gefährt stands. It never touches
// pricing or invoicing. Geometry is opaque JSON the frontend planner owns; the
// backend validates only that it is well-formed and size-capped, then stores and
// returns it verbatim.

// normalizeGeometry validates the opaque planner geometry and returns the bytes to
// store. Empty/absent/null geometry becomes an empty object so the column stays
// non-null. Reports false when the blob is malformed or over the size cap.
func normalizeGeometry(raw json.RawMessage) (json.RawMessage, bool) {
	s := bytes.TrimSpace(raw)
	if len(s) == 0 || string(s) == "null" {
		return json.RawMessage(`{}`), true
	}
	if len(s) > maxGeometryLen || !json.Valid(s) {
		return nil, false
	}
	return s, true
}

// --- Garages ---

// ListGarages returns all garages with a derived hall count, newest sort first.
func (h *Handler) ListGarages(w http.ResponseWriter, r *http.Request) {
	rows, err := h.Pool.Query(r.Context(),
		`SELECT g.id, g.name, g.sort_order, g.created_at, g.updated_at,
		        (SELECT count(*) FROM halls WHERE garage_id = g.id)
		   FROM garages g
		  ORDER BY g.sort_order, lower(g.name)`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()
	out := []models.Garage{}
	for rows.Next() {
		var g models.Garage
		if err := rows.Scan(&g.ID, &g.Name, &g.SortOrder, &g.CreatedAt, &g.UpdatedAt, &g.HallCount); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		out = append(out, g)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

type garageRequest struct {
	Name      string `json:"name"`
	SortOrder int    `json:"sort_order"`
}

// CreateGarage adds a garage (editor).
func (h *Handler) CreateGarage(w http.ResponseWriter, r *http.Request) {
	var req garageRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	var g models.Garage
	err := h.Pool.QueryRow(r.Context(),
		`INSERT INTO garages (name, sort_order) VALUES ($1,$2)
		 RETURNING id, name, sort_order, created_at, updated_at`,
		req.Name, req.SortOrder,
	).Scan(&g.ID, &g.Name, &g.SortOrder, &g.CreatedAt, &g.UpdatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a garage with that name already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create garage")
		return
	}
	h.auditCreated(r, "garage", g.ID, "created garage "+g.Name,
		map[string]any{"name": g.Name, "sort_order": g.SortOrder})
	writeJSON(w, http.StatusCreated, g)
}

// UpdateGarage renames/reorders a garage (editor).
func (h *Handler) UpdateGarage(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req garageRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	// The `prev` CTE returns the pre-update values in the SAME statement, so the
	// audit diff is atomic with the change (no second round-trip, no race).
	var prev garageRequest
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT name, sort_order FROM garages WHERE id=$3)
		 UPDATE garages SET name=$1, sort_order=$2, updated_at=now() WHERE id=$3
		 RETURNING (SELECT name FROM prev), (SELECT sort_order FROM prev)`,
		req.Name, req.SortOrder, id).Scan(&prev.Name, &prev.SortOrder)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "garage not found")
			return
		}
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a garage with that name already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update garage")
		return
	}
	h.auditChange(r, "update", "garage", id, "updated garage "+req.Name, diffFields(prev, req))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// lockHallsToDeleteTx locks the halls that match, their spots and the vehicles on them, each
// in id order as every writer of a hall takes them. The cascade of the delete reaches the
// same rows in no order of its own.
func lockHallsToDeleteTx(ctx context.Context, tx pgx.Tx, which string, id int64) error {
	halls := `SELECT id FROM halls WHERE ` + which
	spots := `SELECT id FROM spots WHERE hall_id IN (` + halls + `)`
	for _, lock := range []string{
		halls + ` ORDER BY id FOR UPDATE`,
		spots + ` ORDER BY id FOR UPDATE`,
		`SELECT id FROM vehicles WHERE spot_id IN (` + spots + `) ORDER BY id FOR NO KEY UPDATE`,
	} {
		if _, err := tx.Exec(ctx, lock, id); err != nil {
			return err
		}
	}
	return nil
}

// DeleteGarage removes a garage and (via ON DELETE CASCADE) its halls and spots;
// any vehicles on those spots are freed (ON DELETE SET NULL on vehicles.spot_id).
func (h *Handler) DeleteGarage(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// RETURNING names what was deleted; an id alone is unresolvable afterwards.
	var delName string
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		// The garage first: no hall joins it any more.
		if _, err := tx.Exec(r.Context(), `SELECT 1 FROM garages WHERE id=$1 FOR UPDATE`, id); err != nil {
			return err
		}
		if err := lockHallsToDeleteTx(r.Context(), tx, "garage_id=$1", id); err != nil {
			return err
		}
		return tx.QueryRow(r.Context(), `DELETE FROM garages WHERE id=$1 RETURNING name`, id).Scan(&delName)
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "garage not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete garage")
		return
	}
	h.auditDeleted(r, "garage", id, "deleted garage "+delName, map[string]any{"name": delName})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// --- Halls ---

// layoutForReader is the SQL for the layout of halls h a caller gets: without the building
// plan drawn under it unless $2 (mayEditLayout). It is there to draw over; the hall view
// never shows it.
const layoutForReader = `CASE WHEN $2 OR jsonb_typeof(h.geometry) <> 'object' THEN h.geometry ELSE h.geometry - 'plan' END`

// ListHalls returns the halls of a garage with a derived spot count.
func (h *Handler) ListHalls(w http.ResponseWriter, r *http.Request) {
	garageID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	rows, err := h.Pool.Query(r.Context(),
		`SELECT h.id, h.garage_id, h.name, `+layoutForReader+`, h.sort_order, h.created_at, h.updated_at, h.rev,
		        (SELECT count(*) FROM spots WHERE hall_id = h.id)
		   FROM halls h
		  WHERE h.garage_id = $1
		  ORDER BY h.sort_order, lower(h.name)`, garageID, mayEditLayout(r))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()
	out := []models.Hall{}
	for rows.Next() {
		var hl models.Hall
		if err := rows.Scan(&hl.ID, &hl.GarageID, &hl.Name, &hl.Geometry, &hl.SortOrder,
			&hl.CreatedAt, &hl.UpdatedAt, &hl.Rev, &hl.SpotCount); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		out = append(out, hl)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

type hallRequest struct {
	Name      string          `json:"name"`
	Geometry  json.RawMessage `json:"geometry"`
	SortOrder int             `json:"sort_order"`
	// Rev is the revision the client loaded. Absent (a browser tab that still runs
	// an older script) means "do not check"; present and stale is answered with 409.
	Rev *int `json:"rev"`
}

// CreateHall adds a hall to a garage (editor).
func (h *Handler) CreateHall(w http.ResponseWriter, r *http.Request) {
	garageID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req hallRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	var hl models.Hall
	err := h.Pool.QueryRow(r.Context(),
		`INSERT INTO halls (garage_id, name, geometry, sort_order) VALUES ($1,$2,$3,$4)
		 RETURNING id, garage_id, name, geometry, sort_order, created_at, updated_at`,
		garageID, req.Name, geom, req.SortOrder,
	).Scan(&hl.ID, &hl.GarageID, &hl.Name, &hl.Geometry, &hl.SortOrder, &hl.CreatedAt, &hl.UpdatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a hall with that name already exists in this garage")
			return
		}
		if isForeignKeyViolation(err) {
			writeError(w, http.StatusNotFound, "garage not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create hall")
		return
	}
	h.auditCreated(r, "hall", hl.ID, "created hall "+hl.Name,
		map[string]any{"name": hl.Name, "garage_id": hl.GarageID, "sort_order": hl.SortOrder})
	writeJSON(w, http.StatusCreated, hl)
}

// UpdateHall edits a hall's floor geometry and order (editor).
//
// A request that carries rev is a layout save of the planner or the Hallenansicht.
// It leaves the name alone: the client sends the name it loaded, and a rename by
// another session does not advance rev, so writing that name would undo the
// rename. Renaming is RenameHall. Only a request without rev (a browser tab that
// still runs an older script) also writes the name, as before.
//
// A layout save may carry "spots": spots of the hall moved together with the
// layout. They are written in the same transaction with the checks of the
// batch's "spots" entries; any refusal answers 409 with its code and nothing is
// saved. It may also carry "shift": {dx, dy}, a client moving its
// origin. Then every spot of the hall moves by it in the same transaction, the
// ones the client never saw included, so the floor and its spots stay in one
// coordinate frame; the "spots" entries are in the new frame.
func (h *Handler) UpdateHall(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		hallRequest
		Spots *[]spotBatchMove `json:"spots"`
		Shift *spotShift       `json:"shift"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Rev == nil {
		if req.Name == "" {
			writeError(w, http.StatusBadRequest, "name is required")
			return
		}
		if !validNameLength(req.Name) {
			writeError(w, http.StatusBadRequest, "name is too long")
			return
		}
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	if req.Spots != nil || req.Shift != nil {
		var moves []spotBatchMove
		if req.Spots != nil {
			moves = *req.Spots
		}
		h.updateHallWithSpots(w, r, id, req.hallRequest, geom, moves, req.Shift)
		return
	}
	// `prev` returns the pre-update values atomically with the write (see UpdateGarage).
	var prevName, newName string
	var prevSort int
	var prevGeom []byte
	var newRev int
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT name, sort_order, geometry FROM halls WHERE id=$4)
		 UPDATE halls SET name=CASE WHEN $5::int IS NULL THEN $1 ELSE name END,
		        geometry=$2, sort_order=$3, rev=rev+1, updated_at=now()
		  WHERE id=$4 AND ($5::int IS NULL OR rev=$5)
		 RETURNING (SELECT name FROM prev), (SELECT sort_order FROM prev), (SELECT geometry FROM prev), rev, name`,
		req.Name, geom, req.SortOrder, id, req.Rev).Scan(&prevName, &prevSort, &prevGeom, &newRev, &newName)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Either the hall is gone or another session saved first.
			var cur int
			if h.Pool.QueryRow(r.Context(), `SELECT rev FROM halls WHERE id=$1`, id).Scan(&cur) == nil {
				writeJSON(w, http.StatusConflict, map[string]any{"error": "the hall layout was changed in the meantime", "rev": cur})
				return
			}
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a hall with that name already exists in this garage")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	// A layout save cannot change the name. The name read as "before" may be older
	// than the row lock (a rename that committed while this write waited), and the
	// trail must not put that rename down to this save.
	if req.Rev != nil {
		prevName = newName
	}
	planBefore, planAfter := geometryAudit(prevGeom, geom)
	changes := diffFields(
		hallSaveAudit{Name: prevName, SortOrder: prevSort, FloorPlanOf: planBefore},
		hallSaveAudit{Name: newName, SortOrder: req.SortOrder, FloorPlanOf: planAfter})
	h.auditChange(r, "update", "hall", id, "updated hall "+newName, changes)
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rev": newRev})
}

// hallSaveAudit is what the trail records of a hall save. The floor plan is a
// large opaque blob — a full before/after would drown the trail, so record only
// THAT it changed alongside the readable fields.
type hallSaveAudit struct {
	Name        string `json:"name"`
	SortOrder   int    `json:"sort_order"`
	FloorPlanOf string `json:"floor_plan"`
}

// spotShift is the origin shift of a layout save: every spot of the hall moves
// by dx, dy meters.
type spotShift struct {
	DX float64 `json:"dx"`
	DY float64 `json:"dy"`
}

// maxShiftMetres bounds an origin shift; the planner grows its canvas by a few
// meters at a time.
const maxShiftMetres = 100000

// maxLayoutSaveSpots bounds the "spots" of one layout save. It is not the
// auto-arrange cap (maxBatchSpots): an origin shift no longer lists the spots it
// moves, so the entries are the spots edited since the last save, and a hall
// would need thousands of them for this to apply.
const maxLayoutSaveSpots = 5000

// updateHallWithSpots is a layout save with "spots" and/or "shift": the layout
// and the spots in one transaction, so that a reload never shows the floor in one
// coordinate frame and its spots in another. Locks as the batch takes them: the
// hall row (which every layout save, placement and move locks first), then the
// spots (with a shift: all of the hall's), then their vehicles. The answer adds
// "versions", the new version of every written spot by id; with a shift that is
// every spot of the hall, and "prev_versions" holds the version each had before,
// so the client adopts a new version only for a spot it knew in that state.
func (h *Handler) updateHallWithSpots(w http.ResponseWriter, r *http.Request, id int64, req hallRequest, geom json.RawMessage, moves []spotBatchMove, shift *spotShift) {
	// The spots were computed against the layout this save replaces; without its
	// revision nothing says they still fit it.
	if req.Rev == nil {
		writeError(w, http.StatusBadRequest, "spots need rev")
		return
	}
	if shift != nil && (math.Abs(shift.DX) > maxShiftMetres || math.Abs(shift.DY) > maxShiftMetres) {
		writeError(w, http.StatusBadRequest, "invalid shift")
		return
	}
	if len(moves) > maxLayoutSaveSpots {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "too many spots in one layout save",
			"code": "too_many_spots", "count": len(moves), "limit": maxLayoutSaveSpots})
		return
	}
	batch, bad := parseSpotBatch(moves, nil, nil, maxLayoutSaveSpots)
	if bad != nil {
		bad.write(w)
		return
	}
	batch.shift = shift
	ctx := r.Context()
	var newRev int
	var res spotBatchResult
	err := h.retryTx(ctx, func(tx pgx.Tx) error {
		rev, found, err := lockHallPlacements(ctx, tx, id)
		if err != nil {
			return err
		}
		if !found {
			return &spotConflict{status: http.StatusNotFound, msg: "hall not found"}
		}
		// The answer of a stale save without spots: {"error", "rev"}, no code.
		if rev != *req.Rev {
			return &spotConflict{status: http.StatusConflict, msg: "the hall layout was changed in the meantime", rev: &rev}
		}
		var name string
		var prevSort int
		var prevGeom []byte
		if err := tx.QueryRow(ctx,
			`WITH prev AS (SELECT sort_order, geometry FROM halls WHERE id=$3)
			 UPDATE halls SET geometry=$1, sort_order=$2, rev=rev+1, updated_at=now() WHERE id=$3
			 RETURNING (SELECT sort_order FROM prev), (SELECT geometry FROM prev), rev, name`,
			geom, req.SortOrder, id).Scan(&prevSort, &prevGeom, &newRev, &name); err != nil {
			return err
		}
		if res, err = h.applySpotBatchTx(ctx, tx, r, id, newRev, batch); err != nil {
			return err
		}
		planBefore, planAfter := geometryAudit(prevGeom, geom)
		return h.auditChangeTx(ctx, tx, r, "update", "hall", id, "updated hall "+name, diffFields(
			hallSaveAudit{Name: name, SortOrder: prevSort, FloorPlanOf: planBefore},
			hallSaveAudit{Name: name, SortOrder: req.SortOrder, FloorPlanOf: planAfter}))
	})
	if writeSpotBatchError(w, r, err, "could not update hall") {
		return
	}
	out := map[string]any{"status": "ok", "rev": newRev, "versions": res.versions}
	if shift != nil {
		out["prev_versions"] = res.prevVersions
	}
	writeJSON(w, http.StatusOK, out)
}

// hallSettingsPatch holds the hall settings the "Abstand" dialog of the
// Hallenansicht writes. A key that is absent stays as stored.
type hallSettingsPatch struct {
	Buffer  *bool    `json:"buffer,omitempty"`
	BufferM *float64 `json:"bufferM,omitempty"`
}

// UnmarshalJSON reads the two keys and passes over any other setting: a client
// that sends the whole settings object still changes only these.
func (p *hallSettingsPatch) UnmarshalJSON(b []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	*p = hallSettingsPatch{}
	if v, ok := raw["buffer"]; ok {
		if err := json.Unmarshal(v, &p.Buffer); err != nil {
			return err
		}
	}
	if v, ok := raw["bufferM"]; ok {
		if err := json.Unmarshal(v, &p.BufferM); err != nil {
			return err
		}
	}
	return nil
}

// UpdateHallSettings merges those settings into geometry.settings:
// PUT /api/halls/{id}/settings. Everything else in the stored geometry stays as it
// is. Same revision check and answer as the
// layout save (UpdateHall), and it advances rev like one.
func (h *Handler) UpdateHallSettings(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Settings hallSettingsPatch `json:"settings"`
		Rev      *int              `json:"rev"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Rev == nil {
		writeError(w, http.StatusBadRequest, "rev is required")
		return
	}
	if req.Settings.Buffer == nil && req.Settings.BufferM == nil {
		writeError(w, http.StatusBadRequest, "settings is empty")
		return
	}
	if m := req.Settings.BufferM; m != nil && (math.IsNaN(*m) || *m < 0 || *m > 5) {
		writeError(w, http.StatusBadRequest, "bufferM must be between 0 and 5")
		return
	}
	patch, err := json.Marshal(req.Settings)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var rev int
	var name string
	var isObject bool
	var prevSettings []byte
	// An empty list or null is the layout of a hall from before layouts were
	// objects. The plan draws it as the default hall and offers the dialog, so it
	// counts as {} here.
	err = tx.QueryRow(ctx,
		`SELECT rev, name, jsonb_typeof(geometry) = 'object' OR geometry IN ('[]'::jsonb, 'null'::jsonb),
		        CASE WHEN jsonb_typeof(geometry->'settings') = 'object' THEN geometry->'settings' ELSE '{}'::jsonb END
		   FROM halls WHERE id=$1 FOR UPDATE`, id).Scan(&rev, &name, &isObject, &prevSettings)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	if rev != *req.Rev {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "the hall layout was changed in the meantime", "rev": rev})
		return
	}
	if !isObject {
		writeError(w, http.StatusBadRequest, "the hall has no layout to carry settings")
		return
	}
	var newSettings, merged []byte
	if err := tx.QueryRow(ctx,
		`UPDATE halls SET geometry = jsonb_set(CASE WHEN jsonb_typeof(geometry) = 'object' THEN geometry ELSE '{}'::jsonb END,
		                                       '{settings}', $1::jsonb || $2::jsonb),
		        rev=rev+1, updated_at=now()
		  WHERE id=$3 RETURNING geometry->'settings', geometry`, prevSettings, patch, id).Scan(&newSettings, &merged); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	// The cap of a layout save holds for the merged layout too. It is measured as a
	// save measures it, without the blanks the database prints between the parts.
	// Returning here rolls the write back: no new revision, no trail entry.
	var compact bytes.Buffer
	if err := json.Compact(&compact, merged); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	if compact.Len() > maxGeometryLen {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	// Only the two keys of the dialog go into the trail, before and after.
	var before, after map[string]any
	_ = json.Unmarshal(prevSettings, &before)
	_ = json.Unmarshal(newSettings, &after)
	pick := func(m map[string]any) map[string]any {
		return map[string]any{"buffer": m["buffer"], "buffer_m": m["bufferM"]}
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "hall", id, "updated spacing of hall "+name,
		diffFields(pick(before), pick(after))); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update hall")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rev": rev + 1})
}

// RenameHall changes only a hall's name (editor). The floor plan is not part of
// the request, so a rename can neither reset nor overwrite a plan that another
// session changed in the meantime.
func (h *Handler) RenameHall(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Name = trim(req.Name)
	if req.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}
	if !validNameLength(req.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	var prevName string
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT name FROM halls WHERE id=$2)
		 UPDATE halls SET name=$1, updated_at=now() WHERE id=$2
		 RETURNING (SELECT name FROM prev)`, req.Name, id).Scan(&prevName)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a hall with that name already exists in this garage")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not rename hall")
		return
	}
	type hallName struct {
		Name string `json:"name"`
	}
	h.auditChange(r, "update", "hall", id, "renamed hall "+req.Name,
		diffFields(hallName{Name: prevName}, hallName{Name: req.Name}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DeleteHall removes a hall and (CASCADE) its spots; vehicles on those spots are
// freed (SET NULL).
func (h *Handler) DeleteHall(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var delName string
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		if err := lockHallsToDeleteTx(r.Context(), tx, "id=$1", id); err != nil {
			return err
		}
		return tx.QueryRow(r.Context(), `DELETE FROM halls WHERE id=$1 RETURNING name`, id).Scan(&delName)
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete hall")
		return
	}
	h.auditDeleted(r, "hall", id, "deleted hall "+delName, map[string]any{"name": delName})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// --- Spots ---

// spotAwaySQL: the vehicle v is "kurz weg". spotHeldSQL: an unended pause will bring its vehicle
// back to the spot s. The server refuses to delete such a spot, so a planner keeps it fixed
// instead of planning its removal. The plan shows both, and spotsSeenConflict compares them.
const (
	spotAwaySQL = `EXISTS (SELECT 1 FROM vehicle_pauses pz WHERE pz.vehicle_id = v.id AND NOT pz.ended AND pz.start_date <= CURRENT_DATE)`
	spotHeldSQL = `EXISTS (SELECT 1 FROM vehicle_pauses pz WHERE pz.prev_spot_id = s.id AND NOT pz.ended)`
)

// spotsOfHall loads a hall's spots with the Gefährt (if any) currently on each.
func spotsOfHall(ctx context.Context, q dbQuerier, hallID int64) ([]models.Spot, error) {
	rows, err := q.Query(ctx,
		`SELECT s.id, s.hall_id, s.label, s.geometry, s.created_at, s.updated_at,
		        v.id,
		        COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'),
		        COALESCE(cat.name, ''),
		        v.person_id, trim(p.first_name || ' ' || p.last_name),
		        -- Tarif-Standardmaße auch HIER einsetzen, nicht nur in der Ablageleiste
		        -- (ListUnassignedVehicles). Sonst trägt dasselbe Gefährt in der Leiste
		        -- Höhe und Gewicht, verliert sie aber in dem Moment, in dem es auf einem
		        -- Platz liegt — und der Planer schaltet damit still seine Torhöhen- und
		        -- Traglastwarnung ab (heightOK/weightOK behandeln null als "passt").
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(v.height_m, cat.default_height_m), COALESCE(v.weight_t, cat.default_weight_t),
		        COALESCE(v.needs_power, false),
		        v.planner_symbol,
		        (SELECT vp.id FROM vehicle_photos vp WHERE vp.vehicle_id = v.id AND vp.handover_id IS NULL ORDER BY vp.sort_order, vp.created_at DESC, vp.id LIMIT 1),
		        `+spotAwaySQL+`,
		        -- Hallenansicht: Kennzeichen für die Suche, Status und Vertragsende für
		        -- "Abholung in N Tagen", die laufende Ruhezeit für "Wieder da". Keine Beträge.
		        COALESCE(v.license_plate, ''), COALESCE(v.status, ''),
		        to_char(v.start_date, 'YYYY-MM-DD'), to_char(v.end_date, 'YYYY-MM-DD'),
		        (SELECT pz.id FROM vehicle_pauses pz WHERE pz.vehicle_id = v.id AND NOT pz.ended AND pz.start_date <= CURRENT_DATE ORDER BY pz.start_date DESC, pz.id DESC LIMIT 1),
		        `+spotHeldSQL+`,
		        COALESCE(v.archived, false)
		   FROM spots s
		   LEFT JOIN vehicles   v   ON v.spot_id = s.id
		   LEFT JOIN categories cat ON cat.id = v.category_id
		   LEFT JOIN persons    p   ON p.id = v.person_id
		  WHERE s.hall_id = $1
		  ORDER BY lower(s.label)`, hallID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []models.Spot{}
	for rows.Next() {
		var s models.Spot
		var vehID, personID *int64
		var vehLabel, vehType, personName *string
		var archived bool
		if err := rows.Scan(&s.ID, &s.HallID, &s.Label, &s.Geometry, &s.CreatedAt, &s.UpdatedAt,
			&vehID, &vehLabel, &vehType, &personID, &personName,
			&s.LengthM, &s.WidthM, &s.HeightM, &s.WeightT, &s.NeedsPower, &s.PlannerSymbol, &s.PhotoID, &s.Away,
			&s.LicensePlate, &s.VehicleStatus, &s.StartDate, &s.EndDate, &s.PauseID, &s.Held, &archived); err != nil {
			return nil, err
		}
		if vehID != nil {
			s.VehicleID = vehID
			s.VehicleLabel = derefStr(vehLabel, "")
			s.VehicleType = derefStr(vehType, "")
			s.PersonID = personID
			s.PersonName = derefStr(personName, "")
			s.VehicleClosed = archived || !placeableStatus(s.VehicleStatus)
		} else {
			s.LicensePlate, s.VehicleStatus, s.StartDate, s.EndDate, s.PauseID = "", "", nil, nil, nil
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// GetHallPlan returns a hall (with floor geometry) and its spots (with vehicle
// assignment) in one shot — everything the planner needs to render.
func (h *Handler) GetHallPlan(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var hl models.Hall
	var garageName, draftName string
	var hasDraft bool
	var draftBy *int64
	var draftAt *time.Time
	var draftBase *int
	var batchEpoch, batchSeq int64
	// The hall and its spots from one snapshot: read one after the other, a layout
	// save with an origin shift committing in between would hand out the floor in
	// one coordinate frame and the spots in the other, with their versions.
	ctx := r.Context()
	tx, err := h.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	err = tx.QueryRow(ctx,
		`SELECT h.id, h.garage_id, h.name, `+layoutForReader+`, h.sort_order, h.created_at, h.updated_at, g.name,
		        h.rev, h.draft_geometry IS NOT NULL, h.draft_by, h.draft_by_name, h.draft_at, h.draft_base_rev, `+batchEpochFor("$3")+`, `+batchSeqNow+`
		   FROM halls h JOIN garages g ON g.id = h.garage_id
		  WHERE h.id=$1`, id, mayEditLayout(r), batchUserID(r),
	).Scan(&hl.ID, &hl.GarageID, &hl.Name, &hl.Geometry, &hl.SortOrder, &hl.CreatedAt, &hl.UpdatedAt, &garageName,
		&hl.Rev, &hasDraft, &draftBy, &draftName, &draftAt, &draftBase, &batchEpoch, &batchSeq)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// Who holds an open draft, since when and on which revision is the editors'
	// business, as the draft itself is: other roles get the plan without it.
	if hasDraft && mayEditLayout(r) {
		info := hallDraftInfo{ByName: draftName}
		if draftBy != nil {
			info.ByID = *draftBy
		}
		if draftAt != nil {
			info.At = *draftAt
		}
		if draftBase != nil {
			info.BaseRev = *draftBase
		}
		hl.Draft = info
	}
	spots, err := spotsOfHall(ctx, tx, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"hall":        hl,
		"garage_name": garageName,
		"spots":       spots,
		"batch_epoch": batchEpoch,
		"batch_seq":   batchSeq, // SettleSpotBatch (after_seq)
	})
}

type spotRequest struct {
	Label    string          `json:"label"`
	Geometry json.RawMessage `json:"geometry"`
	// HallRev, when present, is the revision of the hall's layout the client
	// checked the position against. The write then
	// runs under the hall lock and is refused when another layout stands by now.
	HallRev *int `json:"hall_rev"`
}

// CreateSpot adds a Stellplatz to a hall (editor).
func (h *Handler) CreateSpot(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req spotRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Label = trim(req.Label)
	if req.Label == "" {
		writeError(w, http.StatusBadRequest, "label is required")
		return
	}
	if !validNameLength(req.Label) {
		writeError(w, http.StatusBadRequest, "label is too long")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	ctx := r.Context()
	// The insert runs under the hall lock: with a layout revision, so that no
	// layout save slips in between the comparison and the write; and always, so
	// that a layout save that shifts the origin (and with it every spot of the
	// hall) sees this spot or runs after it, never next to it.
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create spot")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rev, found, err := lockHallPlacements(ctx, tx, hallID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create spot")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "hall not found")
		return
	}
	if layoutMoved(w, req.HallRev, rev) {
		return
	}
	var s models.Spot
	err = tx.QueryRow(ctx,
		`INSERT INTO spots (hall_id, label, geometry) VALUES ($1,$2,$3)
		 RETURNING id, hall_id, label, geometry, created_at, updated_at`,
		hallID, req.Label, geom,
	).Scan(&s.ID, &s.HallID, &s.Label, &s.Geometry, &s.CreatedAt, &s.UpdatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a spot with that label already exists in this hall")
			return
		}
		if isForeignKeyViolation(err) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create spot")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not create spot")
		return
	}
	h.auditCreated(r, "spot", s.ID, "created spot "+s.Label,
		map[string]any{"label": s.Label, "hall_id": s.HallID})
	writeJSON(w, http.StatusCreated, s)
}

// UpdateSpot edits a spot's label and geometry (editor). The answer carries the
// spot's new version.
func (h *Handler) UpdateSpot(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		spotRequest
		// ExpectVersion, when present, is the spot's version the client edited
		// (the plan's updated_at or a write's "version"); another one by now is
		// 409 "changed" and nothing is written.
		ExpectVersion *time.Time `json:"expect_version"`
		// VehicleID or ExpectEmpty, when present, is who the client believes
		// stands on the spot; anyone else by now is 409 "changed". A spot without a
		// size of its own is drawn with its vehicle's, so a write computed from a
		// former occupant would store that one's footprint.
		VehicleID   *int64 `json:"vehicle_id"`
		ExpectEmpty bool   `json:"expect_empty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Label = trim(req.Label)
	if req.Label == "" {
		writeError(w, http.StatusBadRequest, "label is required")
		return
	}
	if !validNameLength(req.Label) {
		writeError(w, http.StatusBadRequest, "label is too long")
		return
	}
	geom, ok := normalizeGeometry(req.Geometry)
	if !ok {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	ctx := r.Context()
	var q rowQuerier = h.Pool
	var tx pgx.Tx
	// With preconditions: the footprint before the write and the spot's hall,
	// for the overlap check after it (spotStaysClear).
	var footBefore footprint
	var hallOf int64
	if req.HallRev != nil || req.ExpectVersion != nil || req.VehicleID != nil || req.ExpectEmpty {
		// With a precondition the write runs under the locks of a move (hall,
		// spot, then its vehicle), so that no layout save or other write slips in
		// between the comparison and the write.
		var err error
		if tx, err = h.Pool.Begin(ctx); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		}
		defer func() { _ = tx.Rollback(ctx) }()
		locked, err := lockSpotInHalls(ctx, tx, id, 0)
		if errors.Is(err, errSpotGone) {
			writeError(w, http.StatusNotFound, "spot not found")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		}
		if layoutMoved(w, req.HallRev, locked.ToRev) {
			return
		}
		if !versionMatches(req.ExpectVersion, locked.Version) {
			writeConflict(w, "changed", "the spot was changed in the meantime")
			return
		}
		if c, err := occupantConflict(ctx, tx, id, req.VehicleID, req.ExpectEmpty); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		} else if c != nil {
			c.write(w)
			return
		}
		if footBefore, err = storedSpotFootprint(ctx, tx, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		}
		hallOf = locked.FromHall
		q = tx
	}
	var prevLabel string
	var prevGeom []byte
	var version time.Time
	err := q.QueryRow(ctx,
		`WITH prev AS (SELECT label, geometry FROM spots WHERE id=$3)
		 UPDATE spots SET label=$1, geometry=$2, updated_at=now() WHERE id=$3
		 RETURNING (SELECT label FROM prev), (SELECT geometry FROM prev), updated_at`,
		req.Label, geom, id).Scan(&prevLabel, &prevGeom, &version)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "spot not found")
			return
		}
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "a spot with that label already exists in this hall")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update spot")
		return
	}
	if tx != nil {
		if clear, err := spotStaysClear(ctx, tx, hallOf, id, footBefore); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		} else if !clear {
			errSpotCovers.write(w)
			return
		}
		if err := tx.Commit(ctx); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		}
	}
	// Geometry is an opaque blob — record whether it changed, not the payload (as for halls).
	geomBefore, geomAfter := geometryAudit(prevGeom, geom)
	h.auditChange(r, "update", "spot", id, "updated spot "+req.Label, diffFields(
		map[string]any{"label": prevLabel, "geometry": geomBefore},
		map[string]any{"label": req.Label, "geometry": geomAfter}))
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "version": version})
}

// spotDeleteExpect is what a client believes about the spot it deletes, from the
// query of DELETE /api/spots/{id}: expect_version (the spot's version as the
// plan or a move gave it) and vehicle_id or expect_empty=1 (who stands on it).
// Away and Placeable come with a batch only (spotBatchRemove).
// Undo of a placement sends them, so it does not take away a placement another
// operator has moved or re-assigned since. hall_rev is the layout revision of the
// spot's hall the client decided against; the delete is refused when
// another one stands by now.
type spotDeleteExpect struct {
	Version   *time.Time
	VehicleID *int64
	Empty     bool
	Away      *bool
	Placeable bool
	HallRev   *int
}

func (e spotDeleteExpect) any() bool {
	return e.Version != nil || e.VehicleID != nil || e.Empty || e.Away != nil || e.Placeable || e.HallRev != nil
}

// parseSpotDeleteExpect reads the preconditions; ok is false for a value that
// cannot be read. An unreadable precondition must not count as none, and a key
// that is there with a blank value is one: only a query without any of the
// five keys asks for an unconditional delete.
func parseSpotDeleteExpect(q url.Values) (e spotDeleteExpect, ok bool) {
	if q.Has("expect_version") {
		t, err := time.Parse(time.RFC3339Nano, q.Get("expect_version"))
		if err != nil {
			return e, false
		}
		e.Version = &t
	}
	if q.Has("vehicle_id") {
		id, err := strconv.ParseInt(q.Get("vehicle_id"), 10, 64)
		if err != nil {
			return e, false
		}
		e.VehicleID = &id
	}
	if q.Has("hall_rev") {
		rev, err := strconv.Atoi(q.Get("hall_rev"))
		if err != nil {
			return e, false
		}
		e.HallRev = &rev
	}
	if q.Has("expect_empty") {
		empty, err := strconv.ParseBool(q.Get("expect_empty"))
		if err != nil {
			return e, false
		}
		e.Empty = empty
		// expect_empty=0 alone states nothing to check.
		if !e.any() {
			return e, false
		}
	}
	return e, true
}

// deleteSpotIfUnchanged deletes the spot only when it is still the one the client
// saw. Locks as a move takes them: the hall, then the spot, then the vehicle.
func (h *Handler) deleteSpotIfUnchanged(w http.ResponseWriter, r *http.Request, id int64, expect spotDeleteExpect) {
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	locked, err := lockSpotInHalls(ctx, tx, id, 0)
	if errors.Is(err, errSpotGone) {
		writeError(w, http.StatusNotFound, "spot not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	err = h.removeSpotTx(ctx, tx, r, id, locked, expect)
	var refused *spotConflict
	if errors.As(err, &refused) {
		refused.write(w)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// checkAway compares, per spot, whether the client saw its vehicle as "kurz weg" (as
// spotsOfHall tells: away) with whether it is. Going away keeps the spot for the return, coming
// back ends that, and neither changes the spot's version or its occupant. Whoever saw the
// vehicle there does not move or remove the place kept since, and whoever meant a place kept
// does not take it from under a vehicle that is back. The caller holds the vehicles on the
// spots locked, which a new pause waits for.
func checkAway(ctx context.Context, tx pgx.Tx, want map[int64]bool) error {
	if len(want) == 0 {
		return nil
	}
	rows, err := tx.Query(ctx,
		`SELECT DISTINCT v.spot_id FROM vehicle_pauses pz JOIN vehicles v ON v.id = pz.vehicle_id
		  WHERE v.spot_id = ANY($1) AND NOT pz.ended AND pz.start_date <= CURRENT_DATE`, slices.Collect(maps.Keys(want)))
	if err != nil {
		return err
	}
	gone, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	for _, id := range slices.Sorted(maps.Keys(want)) {
		switch is := slices.Contains(gone, id); {
		case is && !want[id]:
			return (&spotConflict{status: http.StatusConflict, code: "away", msg: "the vehicle is away for a while and its spot is kept"}).naming("id", id)
		case !is && want[id]:
			return (&spotConflict{status: http.StatusConflict, code: "back", msg: "the vehicle is back on its spot"}).naming("id", id)
		}
	}
	return nil
}

// removeSpotTx deletes a spot the caller has locked (its hall, then the spot)
// when the client's preconditions still hold, and writes the audit entry. It
// refuses with a *spotConflict ("changed", or "layout_changed" for expect.HallRev)
// and also when a running pause names the spot as the place its vehicle returns
// to. The spot batch uses it for its removes as well.
func (h *Handler) removeSpotTx(ctx context.Context, tx pgx.Tx, r *http.Request, id int64, locked lockedSpot, expect spotDeleteExpect) error {
	if !versionMatches(expect.Version, locked.Version) {
		return changedConflict("the spot was moved again in the meantime")
	}
	// Assigning a vehicle writes the vehicle, not the spot: the version alone
	// does not notice another occupant.
	if c, err := occupantConflict(ctx, tx, id, expect.VehicleID, expect.Empty); err != nil {
		return err
	} else if c != nil {
		return c
	}
	// Archived or collected since, the vehicle would be in neither list afterwards.
	if expect.Placeable {
		var archived bool
		var status string
		err := tx.QueryRow(ctx, `SELECT archived, status FROM vehicles WHERE spot_id=$1`, id).Scan(&archived, &status)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil {
			if c := placeableConflict(archived, status, nil); c != nil {
				return c
			}
		}
	}
	// The hall row is locked, so its revision is the one this delete commits under.
	if c := layoutConflict(expect.HallRev, locked.ToRev); c != nil {
		return c
	}
	// A vehicle that is "kurz weg" returns to this spot. Version and occupant do
	// not show that, and the delete would clear the pause's reference to it.
	if held, err := pauseHoldsSpot(ctx, tx, id); err != nil {
		return err
	} else if held {
		return changedConflict("a paused vehicle returns to this spot")
	}
	if expect.Away != nil {
		if err := checkAway(ctx, tx, map[int64]bool{id: *expect.Away}); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM spots WHERE id=$1`, id); err != nil {
		return err
	}
	return h.auditDeletedTx(ctx, tx, r, "spot", id, "deleted spot "+locked.Label,
		map[string]any{"label": locked.Label, "hall_id": locked.FromHall})
}

// DeleteSpot removes a spot; a vehicle standing on it is freed (SET NULL).
// With preconditions in the query (spotDeleteExpect) it answers 409 "changed"
// and deletes nothing when the spot is no longer the one the client saw or a
// running pause names it as the place its vehicle returns to, and
// 409 "layout_changed" when the hall's layout is not the one it named.
func (h *Handler) DeleteSpot(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	expect, ok := parseSpotDeleteExpect(r.URL.Query())
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid precondition")
		return
	}
	if expect.any() {
		h.deleteSpotIfUnchanged(w, r, id, expect)
		return
	}
	var delLabel string
	var delHall int64
	err := h.Pool.QueryRow(r.Context(),
		`DELETE FROM spots WHERE id=$1 RETURNING label, hall_id`, id).Scan(&delLabel, &delHall)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "spot not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	h.auditDeleted(r, "spot", id, "deleted spot "+delLabel,
		map[string]any{"label": delLabel, "hall_id": delHall})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// --- Assignment (1:1, optional) ---

type assignRequest struct {
	VehicleID int64 `json:"vehicle_id"`
	// HallRev, when present, is the layout revision of the spot's hall the client
	// checked the placement against: another one by now is 409 "layout_changed".
	HallRev *int `json:"hall_rev"`
	// ExpectVersion, when present, is the spot's version the client saw: another
	// one by now is 409 "changed".
	ExpectVersion *time.Time `json:"expect_version"`
	// ExpectEmpty says the client believes nobody stands on the spot: a vehicle
	// there by now (this one included) is 409 "changed".
	ExpectEmpty bool `json:"expect_empty"`
	// ExpectUnplaced says the client believes the vehicle stands nowhere and can be
	// placed: refused as a placement is otherwise (placeableConflict). Without it a vehicle
	// that stands elsewhere is moved here.
	ExpectUnplaced bool `json:"expect_unplaced"`
	// ExpectSize, when present, is the vehicle's size the geometry was made for.
	ExpectSize *vehicleSize `json:"expect_size"`
	// Geometry and Label, when present, are written to the spot in the same
	// transaction, after the checks and before the link: the hall view
	// cuts a previous spot to the vehicle's footprint as it places it, and a cut without
	// the link (or the other way round) is not what the operator did.
	Geometry json.RawMessage `json:"geometry"`
	Label    *string         `json:"label"`
}

// AssignSpotVehicle places a Gefährt on a spot (editor). The link is 1:1: the
// partial unique index rejects a second Gefährt on the same spot (409). Moving a
// Gefährt that already stands elsewhere simply frees its previous spot.
//
// It takes the locks of a move (the hall, the spot, then the vehicles) so that
// the optional preconditions hold until the write commits, and advances the
// spot's version: who stands on a spot is part of what a client saw of it. The
// answer carries the new version.
func (h *Handler) AssignSpotVehicle(w http.ResponseWriter, r *http.Request) {
	spotID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req assignRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.VehicleID <= 0 {
		writeError(w, http.StatusBadRequest, "vehicle_id is required")
		return
	}
	// The spot edit that goes with the link, checked as UpdateSpot checks it.
	var geom json.RawMessage
	if s := bytes.TrimSpace(req.Geometry); len(s) > 0 && string(s) != "null" {
		var gok bool
		if geom, gok = normalizeGeometry(req.Geometry); !gok {
			writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
			return
		}
	}
	var label *string
	if req.Label != nil {
		l := trim(*req.Label)
		if l == "" {
			writeError(w, http.StatusBadRequest, "label is required")
			return
		}
		if !validNameLength(l) {
			writeError(w, http.StatusBadRequest, "label is too long")
			return
		}
		label = &l
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Locking the spot also guards its existence: a bad spot id is a clean 404
	// rather than a silent no-op (the UPDATE below targets the vehicle).
	locked, err := lockSpotInHalls(ctx, tx, spotID, 0)
	if errors.Is(err, errSpotGone) {
		writeError(w, http.StatusNotFound, "spot not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if layoutMoved(w, req.HallRev, locked.ToRev) {
		return
	}
	if !versionMatches(req.ExpectVersion, locked.Version) {
		writeConflict(w, "changed", "the spot was changed in the meantime")
		return
	}
	// The vehicle and whoever stands on the spot, locked in id order.
	rows, err := tx.Query(ctx,
		`SELECT id, spot_id FROM vehicles WHERE id=$1 OR spot_id=$2 ORDER BY id FOR UPDATE`, req.VehicleID, spotID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	var found, taken bool
	// Who stood here before? Claiming nil would assert the spot was empty even when
	// another Gefaehrt was displaced by this assignment.
	var prevOccupant *int64
	for rows.Next() {
		var id int64
		var on *int64
		if err := rows.Scan(&id, &on); err != nil {
			rows.Close()
			writeError(w, http.StatusInternalServerError, "could not assign vehicle")
			return
		}
		found = found || id == req.VehicleID
		if on != nil && *on == spotID {
			taken = true
			if id != req.VehicleID {
				prevOccupant = &id
			}
		}
	}
	rows.Close()
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "vehicle not found")
		return
	}
	if req.ExpectEmpty && taken {
		writeConflict(w, "changed", "another vehicle stands on the spot by now")
		return
	}
	if req.ExpectUnplaced || req.ExpectSize != nil {
		if c, err := assignVehicleConflict(ctx, tx, req); err != nil {
			writeError(w, http.StatusInternalServerError, "could not assign vehicle")
			return
		} else if c != nil {
			c.write(w)
			return
		}
	}
	// The footprint before: a new geometry, or the new vehicle's size on a spot
	// without one of its own, must not reach into another spot.
	footBefore, err := storedSpotFootprint(ctx, tx, spotID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if geom != nil || label != nil {
		var newLabel string
		var newGeom []byte
		var geomArg *string // NULL keeps the stored geometry
		if geom != nil {
			g := string(geom)
			geomArg = &g
		}
		err := tx.QueryRow(ctx,
			`UPDATE spots SET label=COALESCE($1, label), geometry=COALESCE($2::jsonb, geometry) WHERE id=$3
			 RETURNING label, geometry`, label, geomArg, spotID).Scan(&newLabel, &newGeom)
		if err != nil {
			if isUniqueViolation(err) {
				writeError(w, http.StatusConflict, "a spot with that label already exists in this hall")
				return
			}
			writeError(w, http.StatusInternalServerError, "could not assign vehicle")
			return
		}
		// The entry UpdateSpot writes for the same edit.
		geomBefore, geomAfter := geometryAudit(locked.Geometry, newGeom)
		if err := h.auditChangeTx(ctx, tx, r, "update", "spot", spotID, "updated spot "+newLabel, diffFields(
			map[string]any{"label": locked.Label, "geometry": geomBefore},
			map[string]any{"label": newLabel, "geometry": geomAfter})); err != nil {
			writeError(w, http.StatusInternalServerError, "could not assign vehicle")
			return
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id=$1, updated_at=now() WHERE id=$2`, spotID, req.VehicleID); err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "this spot is already occupied")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if clear, err := spotStaysClear(ctx, tx, locked.FromHall, spotID, footBefore); err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	} else if !clear {
		errSpotCovers.write(w)
		return
	}
	var version time.Time
	if err := tx.QueryRow(ctx, `UPDATE spots SET updated_at=now() WHERE id=$1 RETURNING updated_at`, spotID).Scan(&version); err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "spot", spotID, "assigned vehicle to spot",
		diffFields(map[string]any{"vehicle_id": prevOccupant}, map[string]any{"vehicle_id": req.VehicleID})); err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "version": version})
}

// assignVehicleConflict checks what the client believes about the vehicle it puts on a spot
// (assignRequest). The caller holds the vehicle locked.
func assignVehicleConflict(ctx context.Context, tx pgx.Tx, req assignRequest) (*spotConflict, error) {
	var archived bool
	var status string
	var on *int64
	var length, width *float64
	if err := tx.QueryRow(ctx,
		`SELECT v.archived, v.status, v.spot_id, COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m)
		   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id WHERE v.id=$1`, req.VehicleID).Scan(&archived, &status, &on, &length, &width); err != nil {
		return nil, err
	}
	if req.ExpectUnplaced {
		if c := placeableConflict(archived, status, on); c != nil {
			return c, nil
		}
	}
	return req.ExpectSize.conflict(length, width), nil
}

// UnassignSpotVehicle frees whichever Gefährt currently stands on the spot (editor).
func (h *Handler) UnassignSpotVehicle(w http.ResponseWriter, r *http.Request) {
	spotID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// RETURNING names which Gefährt was freed; "freed spot" alone loses that.
	// The spot is locked before its vehicle, as every spot write does, and gets a
	// new version: a spot without its own size takes the vehicle's, so freeing it
	// changes its footprint, and a layout reviewed against it must notice.
	var freed []int64
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		freed = nil
		var one int
		if err := tx.QueryRow(r.Context(), `SELECT 1 FROM spots WHERE id=$1 FOR UPDATE`, spotID).Scan(&one); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		rows, err := tx.Query(r.Context(),
			`UPDATE vehicles SET spot_id=NULL, updated_at=now() WHERE spot_id=$1 RETURNING id`, spotID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var vid int64
			if err := rows.Scan(&vid); err != nil {
				rows.Close()
				return err
			}
			freed = append(freed, vid)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(freed) > 0 {
			_, err = tx.Exec(r.Context(), `UPDATE spots SET updated_at=now() WHERE id=$1`, spotID)
		}
		return err
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not unassign vehicle")
		return
	}
	h.auditChange(r, "update", "spot", spotID, "freed spot",
		diffFields(map[string]any{"vehicle_ids": freed}, map[string]any{"vehicle_ids": []int64{}}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// unassignedVehicle is the projection for the "nicht platziert" palette — it
// carries the physical dimensions so the planner can draw the footprint and run
// its fit checks the moment a Gefährt is dragged onto the floor.
type unassignedVehicle struct {
	ID    int64  `json:"id"`
	Label string `json:"label"`
	// Plate on its own: Label is the plate only when the Gefährt has no name, and
	// the search of the Hallenansicht promises to find a Kennzeichen either way.
	Plate      string   `json:"plate"`
	Type       string   `json:"type"`
	PersonID   *int64   `json:"person_id,omitempty"`
	PersonName string   `json:"person_name"`
	LengthM    *float64 `json:"length_m,omitempty"`
	WidthM     *float64 `json:"width_m,omitempty"`
	HeightM    *float64 `json:"height_m,omitempty"`
	WeightT    *float64 `json:"weight_t,omitempty"`
	// Für den Platzvorschlag (Ausbau 33): Strom bei Ladebedarf, frühe Abholung ans Tor.
	NeedsPower bool    `json:"needs_power"`
	EndDate    *string `json:"end_date"`
	// PlannerSymbol: das eigens gewählte Symbol, wie es der Plan für platzierte nennt.
	PlannerSymbol *string `json:"planner_symbol,omitempty"`
	// Ausbauplan O3: der letzte Platz, auf dem das Gefährt oder sein Vorgänger aus
	// „Erneut einstellen“ stand (Belegungshistorie), wenn es diesen Platz noch gibt.
	// Der Planer nennt ihn zuerst, sofern er frei ist und das Gefährt dort gültig steht.
	PrevSpotID    *int64  `json:"prev_spot_id,omitempty"`
	PrevHallID    *int64  `json:"prev_hall_id,omitempty"`
	PrevSpotLabel *string `json:"prev_spot_label,omitempty"`
	PrevFromCopy  bool    `json:"prev_from_copy,omitempty"`
}

// ListUnassignedVehicles returns active Gefährte that stand on no spot yet — the
// candidates for the "nicht platziert" palette, with dimensions. Only stored and
// reserved ones: a collected Gefährt loses its spot and stays unarchived while it
// is unpaid, but it has left the hall and must not be offered for placing
// (PlaceVehicle refuses it as well).
func (h *Handler) ListUnassignedVehicles(w http.ResponseWriter, r *http.Request) {
	rows, err := h.Pool.Query(r.Context(),
		`SELECT v.id,
		        COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'),
		        COALESCE(v.license_plate, ''),
		        COALESCE(cat.name, ''),
		        v.person_id, trim(p.first_name || ' ' || p.last_name),
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(v.height_m, cat.default_height_m), COALESCE(v.weight_t, cat.default_weight_t),
		        v.needs_power, to_char(v.end_date, 'YYYY-MM-DD'), v.planner_symbol,
		        prev.spot_id, prev.hall_id, prev.label, COALESCE(prev.vehicle_id <> v.id, false)
		   FROM vehicles v
		   LEFT JOIN categories cat ON cat.id = v.category_id
		   LEFT JOIN persons    p   ON p.id = v.person_id
		   LEFT JOIN LATERAL (
		        SELECT soh.spot_id, s.hall_id, s.label, soh.vehicle_id
		          FROM spot_occupancy_history soh
		          JOIN spots s ON s.id = soh.spot_id
		         WHERE soh.vehicle_id = v.id OR soh.vehicle_id = v.copied_from
		         ORDER BY soh.started_at DESC, soh.id DESC
		         LIMIT 1) prev ON true
		  WHERE v.spot_id IS NULL AND NOT v.archived AND v.status IN ($1, $2)
		  ORDER BY lower(COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'))`,
		models.StatusStored, models.StatusReserved)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()
	out := []unassignedVehicle{}
	for rows.Next() {
		var uv unassignedVehicle
		if err := rows.Scan(&uv.ID, &uv.Label, &uv.Plate, &uv.Type, &uv.PersonID, &uv.PersonName,
			&uv.LengthM, &uv.WidthM, &uv.HeightM, &uv.WeightT, &uv.NeedsPower, &uv.EndDate, &uv.PlannerSymbol,
			&uv.PrevSpotID, &uv.PrevHallID, &uv.PrevSpotLabel, &uv.PrevFromCopy); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		out = append(out, uv)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// vehicleDimsRequest sets a Gefährt's physical measurements (all optional; null
// clears a value). Bounds mirror the DB CHECK constraint so a bad value is a
// clean 400 rather than a 500 from the constraint.
type vehicleDimsRequest struct {
	LengthM *float64 `json:"length_m"`
	WidthM  *float64 `json:"width_m"`
	HeightM *float64 `json:"height_m"`
	WeightT *float64 `json:"weight_t"`
	// ExpectSpotVersion, when present, is the version of the spot the vehicle
	// stands on as the client loaded it. Another one by now is 409 "changed": the
	// answer's spot_version would otherwise pass the client's next spot write
	// although it never saw the spot as it stands.
	ExpectSpotVersion *time.Time `json:"expect_spot_version"`
	// ExpectUnplaced: the client saw the vehicle stand nowhere, and measures it before it is
	// placed. On a spot by now, the new size would leave that spot's footprint behind
	// unnoticed (409 "already_placed").
	ExpectUnplaced bool `json:"expect_unplaced"`
	// SpotGeometry, when present, is the new geometry of the spot the vehicle
	// stands on (its footprint following the new length and width). It is written
	// in the same transaction as the dimensions, so both are stored or neither:
	// a lost answer or a closed page cannot leave the dimensions saved and the
	// spot at its old size. HallRev is the layout revision that footprint was
	// worked out against (409 "layout_changed" when another stands now). Without
	// a spot under the vehicle the request is refused (409 "changed").
	SpotGeometry json.RawMessage `json:"spot_geometry"`
	HallRev      *int            `json:"hall_rev"`
	// ExpectDims, when present, are the four values (the vehicle's own, else the
	// category's) the client's form started from: it sends all of them back, and one
	// somebody else changed since is not overwritten with the old one (409 "resized").
	ExpectDims *vehicleDims `json:"expect_dims"`
}

type vehicleDims struct {
	vehicleSize
	HeightM *float64 `json:"height_m"`
	WeightT *float64 `json:"weight_t"`
}

// dimPos validates an optional length/width/height (meters): nil is ok (unknown,
// skips fit checks); otherwise it must be > 0 AFTER NUMERIC(6,2) rounding and <= max.
// This mirrors chk_vehicle_dims's "> 0" so zero or sub-centimeter values return a
// clean 400 instead of tripping the DB CHECK constraint (500).
func dimPos(v *float64, max float64) bool {
	return v == nil || (math.Round(*v*100)/100 > 0 && *v <= max)
}

// dimInRange validates the optional weight (tonnes): nil ok, else 0 ≤ v ≤ max
// (inclusive lower bound, matching chk_vehicle_dims's "weight_t >= 0").
func dimInRange(v *float64, max float64) bool {
	return v == nil || (*v >= 0 && *v <= max)
}

// errVehicleMovedOn: the vehicle changed its spot or its size between the unlocked
// read and the lock in SetVehicleDimensions; the write starts over.
var errVehicleMovedOn = errors.New("vehicle changed while its dimensions were set")

func sameDim(a, b *float64) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}

// SetVehicleDimensions updates a Gefährt's length/width/height/weight (editor).
//
// Length and width are the footprint of a spot whose geometry carries no size of
// its own, so changing them counts as a write of the spot the vehicle stands on:
// the spot's updated_at moves with it. A move with expect_version and a layout
// publication with spots_seen then notice it, and the publication, which holds
// the hall's spots FOR SHARE, keeps this write out until it is committed. With
// expect_spot_version the edit is refused (409 "changed") when that spot is no
// longer the version the client loaded.
func (h *Handler) SetVehicleDimensions(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req vehicleDimsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !dimPos(req.LengthM, 60) || !dimPos(req.WidthM, 15) ||
		!dimPos(req.HeightM, 15) || !dimInRange(req.WeightT, 200) {
		writeError(w, http.StatusBadRequest, "dimension out of range")
		return
	}
	var spotGeom json.RawMessage
	withSpot := len(req.SpotGeometry) > 0 && string(req.SpotGeometry) != "null"
	if withSpot {
		// The footprint is for the spot the client saw under the vehicle: without
		// that spot's version it could land on a spot the vehicle moved to since.
		if req.ExpectSpotVersion == nil {
			writeError(w, http.StatusBadRequest, "spot_geometry needs expect_spot_version")
			return
		}
		g, ok := normalizeGeometry(req.SpotGeometry)
		if !ok {
			writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
			return
		}
		spotGeom = g
	}
	ctx := r.Context()
	// spotVersion is the new version of the spot the vehicle stands on, when its
	// footprint changed: the writer's next conditional write of that spot needs it.
	var spotVersion *time.Time
	// now is what counts from here on, for one left empty the category's: the writer's next
	// ExpectDims.
	var now vehicleDims
	// spotAudit is the footprint write, audited after the commit like UpdateSpot's.
	var spotAudit *struct {
		id     int64
		label  string
		before []byte
	}
	write := func(tx pgx.Tx) error {
		spotVersion, spotAudit = nil, nil
		// Before the vehicle, and also for one that stands nowhere: ExpectDims compares what
		// the tariff adds.
		if err := holdTariffs(ctx, tx); err != nil {
			return err
		}
		// The spot is locked before the vehicle, as every spot writer locks them:
		// its hall, the spot, then the vehicle. Which spot that is, is read without
		// a lock and checked again once the vehicle row is locked.
		var spotID, pSpot *int64
		var l0, w0 *float64
		if err := tx.QueryRow(ctx, `SELECT spot_id, length_m, width_m FROM vehicles WHERE id=$1`, id).Scan(&spotID, &l0, &w0); err != nil {
			return err
		}
		if req.ExpectUnplaced && spotID != nil {
			return errAlreadyPlaced
		}
		resized := !sameDim(l0, req.LengthM) || !sameDim(w0, req.WidthM)
		if withSpot && spotID == nil {
			return changedConflict("the vehicle no longer stands on a spot")
		}
		if spotID != nil && (resized || req.ExpectSpotVersion != nil || withSpot) {
			locked, err := lockSpotInHalls(ctx, tx, *spotID, 0)
			if errors.Is(err, errSpotGone) {
				// Deleted since the read: the vehicle stands nowhere now (the foreign
				// key cleared it). Start over rather than answer "vehicle not found".
				return errVehicleMovedOn
			}
			if err != nil {
				return err
			}
			if !versionMatches(req.ExpectSpotVersion, locked.Version) {
				return changedConflict("the spot was changed in the meantime")
			}
			if withSpot {
				if c := layoutConflict(req.HallRev, locked.ToRev); c != nil {
					return c
				}
				// The new footprint is checked like a placement or a move, under the
				// hall lock just taken: one that reaches into another spot refuses the
				// dimensions as well.
				// Sizes the geometry leaves out come from the new dimensions, then the
				// category's defaults, as the plan draws the spot.
				var typ string
				var defL, defW *float64
				if err := tx.QueryRow(ctx,
					`SELECT COALESCE(cat.name, ''), cat.default_length_m, cat.default_width_m
					   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id WHERE v.id=$1`,
					id).Scan(&typ, &defL, &defW); err != nil {
					return err
				}
				footL, footW := req.LengthM, req.WidthM
				if footL == nil {
					footL = defL
				}
				if footW == nil {
					footW = defW
				}
				if taken, err := footprintOccupied(ctx, tx, locked.FromHall, *spotID, spotFootprintOf(spotGeom, footL, footW, typ)); err != nil {
					return err
				} else if taken {
					return &spotConflict{status: http.StatusConflict, code: "occupied", msg: "the new size reaches into another spot"}
				}
				var v time.Time
				var label string
				var before []byte
				err := tx.QueryRow(ctx,
					`WITH prev AS (SELECT label, geometry FROM spots WHERE id=$2)
					 UPDATE spots SET geometry=$1, updated_at=now() WHERE id=$2
					 RETURNING (SELECT label FROM prev), (SELECT geometry FROM prev), updated_at`,
					spotGeom, *spotID).Scan(&label, &before, &v)
				if errors.Is(err, pgx.ErrNoRows) {
					return errVehicleMovedOn
				}
				if err != nil {
					return err
				}
				spotVersion = &v
				spotAudit = &struct {
					id     int64
					label  string
					before []byte
				}{*spotID, label, before}
			} else if resized {
				// A dimensions-only write never moves a plan footprint, whichever
				// client sends it: a spot without a size of its own is drawn with its
				// vehicle's, so it keeps the size it had (stored now, unchecked as it
				// stands) instead of growing into its neighbors unchecked.
				keep := []byte("{}")
				if !hasOwnSize(locked.Geometry) {
					fp, err := storedSpotFootprint(ctx, tx, *spotID)
					if err != nil {
						return err
					}
					if keep, err = json.Marshal(map[string]float64{"w": math.Round(fp.W*100) / 100, "h": math.Round(fp.H*100) / 100}); err != nil {
						return err
					}
				}
				var v time.Time
				err := tx.QueryRow(ctx, `UPDATE spots SET geometry = geometry || $2::jsonb, updated_at=now() WHERE id=$1 RETURNING updated_at`, *spotID, keep).Scan(&v)
				if errors.Is(err, pgx.ErrNoRows) {
					return errVehicleMovedOn
				}
				if err != nil {
					return err
				}
				spotVersion = &v
			}
		}
		var pL, pW, pH, pT, sawL, sawW, sawH, sawT *float64
		err := tx.QueryRow(ctx,
			`WITH prev AS (
			   SELECT v.id, v.spot_id, v.length_m, v.width_m, v.height_m, v.weight_t,
			          COALESCE(v.length_m, cat.default_length_m) AS l, COALESCE(v.width_m, cat.default_width_m) AS w,
			          COALESCE(v.height_m, cat.default_height_m) AS h, COALESCE(v.weight_t, cat.default_weight_t) AS t,
			          cat.default_length_m AS dl, cat.default_width_m AS dw, cat.default_height_m AS dh, cat.default_weight_t AS dt
			     FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id
			    WHERE v.id=$5 FOR UPDATE OF v)
			 UPDATE vehicles v SET length_m=$1, width_m=$2, height_m=$3, weight_t=$4, updated_at=now()
			 FROM prev WHERE v.id=prev.id
			 RETURNING prev.spot_id, prev.length_m, prev.width_m, prev.height_m, prev.weight_t, prev.l, prev.w, prev.h, prev.t,
			           COALESCE(v.length_m, prev.dl), COALESCE(v.width_m, prev.dw), COALESCE(v.height_m, prev.dh), COALESCE(v.weight_t, prev.dt)`,
			req.LengthM, req.WidthM, req.HeightM, req.WeightT, id).Scan(&pSpot, &pL, &pW, &pH, &pT, &sawL, &sawW, &sawH, &sawT,
			&now.LengthM, &now.WidthM, &now.HeightM, &now.WeightT)
		if err != nil {
			return err
		}
		if (pSpot == nil) != (spotID == nil) || (pSpot != nil && *pSpot != *spotID) || !sameDim(pL, l0) || !sameDim(pW, w0) {
			return errVehicleMovedOn
		}
		if e := req.ExpectDims; e != nil {
			if c := e.conflict(sawL, sawW); c != nil {
				return c
			}
			if !sameDim(e.HeightM, sawH) || !sameDim(e.WeightT, sawT) {
				return errResized
			}
		}
		return h.auditChangeTx(ctx, tx, r, "update", "vehicle", id, "updated dimensions", diffFields(
			map[string]any{"length_m": pL, "width_m": pW, "height_m": pH, "weight_t": pT},
			map[string]any{"length_m": req.LengthM, "width_m": req.WidthM,
				"height_m": req.HeightM, "weight_t": req.WeightT}))
	}
	err := pgx.BeginFunc(ctx, h.Pool, write)
	for try := 0; errors.Is(err, errVehicleMovedOn) && try < 2; try++ {
		err = pgx.BeginFunc(ctx, h.Pool, write)
	}
	var refused *spotConflict
	if errors.As(err, &refused) {
		refused.write(w)
		return
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "vehicle not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update dimensions")
		return
	}
	if spotAudit != nil {
		geomBefore, geomAfter := geometryAudit(spotAudit.before, spotGeom)
		h.auditChange(r, "update", "spot", spotAudit.id, "updated spot "+spotAudit.label, diffFields(
			map[string]any{"geometry": geomBefore}, map[string]any{"geometry": geomAfter}))
	}
	res := map[string]any{"status": "ok", "dims": now}
	if spotVersion != nil {
		res["spot_version"] = *spotVersion
	}
	writeJSON(w, http.StatusOK, res)
}

// BatchUpdateSpotGeometry schreibt die Geometrie VIELER Stellplätze einer Halle in
// EINER Transaktion (Hundert 74). Das Auto-Anordnen schickte bisher je Stellplatz
// einen eigenen PUT: fünfzig Gefährte = fünfzig Requests, fünfzig Audit-Zeilen,
// und ein Abbruch in der Mitte hinterließ eine halb angeordnete Halle. Hier gilt
// alles-oder-nichts — genau das, was eine berechnete Anordnung braucht.
//
// Bewusst keine Umbenennungen: das Anordnen benennt nichts um, und ohne
// Label-Schreiben kann der Batch nicht in die Hallen-Eindeutigkeit
// (uq_spots_hall_label) laufen. Einzel-Umbenennungen bleiben bei UpdateSpot.
//
// "Neu anordnen" and its undo in the hall view are one such request each: "remove"
// takes away the spots that no longer fit (each with the checks of a conditional
// DELETE, the pause reference included), "spots" moves the others (each with an
// optional expect_version and expected occupant), "place" puts staged vehicles on
// new spots (each with the checks of PlaceVehicle, against the hall as this
// transaction has changed it so far). Any refusal answers with the code of that
// check and names the entry ("id" or "vehicle_id"); nothing of the batch is
// written. Locks: the hall, then every spot named, then every vehicle involved,
// each in id order. A deadlock with a writer that takes vehicles in another order
// rolled everything back, so the batch is carried out again.
func (h *Handler) BatchUpdateSpotGeometry(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Spots  []spotBatchMove   `json:"spots"`
		Remove []spotBatchRemove `json:"remove"`
		Place  []spotBatchPlace  `json:"place"`
		// HallRev: der Grundriss-Stand, gegen den der Client die Positionen geprüft
		// hat (optional). Weicht er vom Stand der Halle ab, wird nichts geschrieben.
		HallRev *int `json:"hall_rev"`
		// SpotsSeen, when present, are the spots of the hall the arrangement was worked
		// out for (spotsSeenConflict): it also rests on the ones it leaves where they are,
		// the way out of every vehicle for example.
		SpotsSeen *[]seenSpot `json:"spots_seen"`
		// Op, when present, names this request (newOp in hall-view.js): its result is
		// kept, a repeat is answered with it instead of being carried out again, and
		// SettleSpotBatch tells a client that got no answer.
		Op string `json:"op"`
		// UserID is whose page sends a named request; the name counts for that user only. It has to be the account signed in
		// (errOtherUser): only for that one is an answer of SettleSpotBatch final.
		UserID int64 `json:"user_id"`
		// UndoOf is the name of the batch this one takes back (undoneBatchConflict). Needed
		// for undo_of_spot.
		UndoOf string `json:"undo_of"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	epoch, named := batchOpEpoch(req.Op)
	if req.Op != "" && !named {
		writeError(w, http.StatusBadRequest, "op is invalid")
		return
	}
	if named && req.UserID != batchUserID(r) {
		errOtherUser.write(w)
		return
	}
	if _, ok := batchOpEpoch(req.UndoOf); !ok && (req.UndoOf != "" || slices.ContainsFunc(req.Place, func(p spotBatchPlace) bool { return p.UndoOfSpot != nil })) {
		writeError(w, http.StatusBadRequest, "undo_of is missing or invalid")
		return
	}
	if len(req.Spots)+len(req.Remove)+len(req.Place) == 0 {
		writeError(w, http.StatusBadRequest, "spots is empty")
		return
	}
	if !validSpotsSeen(req.SpotsSeen) {
		writeError(w, http.StatusBadRequest, "spots_seen is invalid or too large")
		return
	}
	batch, bad := parseSpotBatch(req.Spots, req.Remove, req.Place, maxBatchSpots)
	if bad != nil {
		bad.write(w)
		return
	}

	ctx := r.Context()
	var res spotBatchResult
	txErr := h.retryTx(ctx, func(tx pgx.Tx) error {
		// Halle zuerst sperren (vor den Plätzen, wie jeder Schreiber): solange die
		// Sperre steht, kann kein Grundriss und keine Platzierung dazwischen kommen.
		rev, found, err := lockHallPlacements(ctx, tx, hallID)
		if err != nil {
			return err
		}
		if !found {
			if len(batch.spotIDs) > 0 {
				return errBatchSpotMissing
			}
			return &spotConflict{status: http.StatusNotFound, msg: "hall not found"}
		}
		if req.Op != "" {
			var done bool
			if res, done, err = storedSpotBatch(ctx, tx, hallID, batchUserID(r), req.Op); err != nil || done {
				return err
			}
			if err := checkBatchEpoch(ctx, tx, hallID, batchUserID(r), epoch); err != nil {
				return err
			}
		}
		if c := layoutConflict(req.HallRev, rev); c != nil {
			return c
		}
		if req.UndoOf != "" {
			if err := undoneBatchConflict(ctx, tx, hallID, batchUserID(r), req.UndoOf); err != nil {
				return err
			}
		}
		if c, err := spotsSeenConflict(ctx, tx, hallID, req.SpotsSeen, batch.vehicleIDs); err != nil {
			return err
		} else if c != nil {
			return c
		}
		if res, err = h.applySpotBatchTx(ctx, tx, r, hallID, rev, batch); err != nil || req.Op == "" {
			return err
		}
		return storeSpotBatch(ctx, tx, hallID, batchUserID(r), req.Op, res)
	})
	if writeSpotBatchError(w, r, txErr, "could not update spots") {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"updated":  len(batch.updates),
		"removed":  len(batch.removes),
		"placed":   res.placed,
		"versions": res.versions,
	})
}

// spotBatchMove is a "spots" entry of the batch (and of a layout save): a spot
// of the hall that gets a new geometry.
type spotBatchMove struct {
	ID       int64           `json:"id"`
	Geometry json.RawMessage `json:"geometry"`
	// ExpectVersion: the spot's version the arrangement was computed from.
	ExpectVersion *time.Time `json:"expect_version"`
	// VehicleID or ExpectEmpty: who the client saw on the spot. A spot without a
	// size of its own is drawn with its occupant's; a move computed from a former
	// occupant would store that one's footprint, and freeing a spot does not
	// change its version.
	VehicleID   *int64 `json:"vehicle_id"`
	ExpectEmpty bool   `json:"expect_empty"`
	// ExpectAway: whether the client saw the vehicle as "kurz weg" (checkAway).
	ExpectAway *bool `json:"expect_away"`
}

// spotBatchRemove is a "remove" entry: a spot taken away with the checks of a
// conditional DELETE.
type spotBatchRemove struct {
	ID            int64      `json:"id"`
	VehicleID     *int64     `json:"vehicle_id"`
	ExpectEmpty   bool       `json:"expect_empty"`
	ExpectAway    *bool      `json:"expect_away"`
	ExpectVersion *time.Time `json:"expect_version"`
	// ExpectPlaceable: the client saw a vehicle that could be placed again.
	ExpectPlaceable bool `json:"expect_placeable"`
}

// spotBatchPlace is a "place" entry: a vehicle put on a new spot.
type spotBatchPlace struct {
	VehicleID int64           `json:"vehicle_id"`
	Geometry  json.RawMessage `json:"geometry"`
	// Label is the base of the new spot's label; without it the vehicle's own, as
	// PlaceVehicle writes it.
	Label string `json:"label"`
	removalUndo
}

// maxBatchSpots: der Batch ist für EINE Halle gedacht, nicht als Massen-Schreib-API.
const maxBatchSpots = 500

// spotBatch is a validated batch: what to remove, move and place, and the ids of
// the spots and vehicles it locks. shift (layout saves only) moves every spot of
// the hall before the updates are written.
type spotBatch struct {
	removes    []spotBatchRemove
	updates    []spotBatchMove
	places     []spotBatchPlace
	spotIDs    []int64
	vehicleIDs []int64
	shift      *spotShift
}

// parseSpotBatch checks the entries before anything is locked: a spot is either
// removed or moved, once; a vehicle is placed once; geometries and labels are
// what a single write would accept; at most limit entries. The refusal is a 400.
func parseSpotBatch(moves []spotBatchMove, removes []spotBatchRemove, places []spotBatchPlace, limit int) (spotBatch, *spotConflict) {
	bad := func(msg string) *spotConflict { return &spotConflict{status: http.StatusBadRequest, msg: msg} }
	if len(moves)+len(removes)+len(places) > limit {
		return spotBatch{}, bad("too many spots in one batch")
	}
	b := spotBatch{
		removes: removes,
		updates: make([]spotBatchMove, 0, len(moves)),
		places:  make([]spotBatchPlace, 0, len(places)),
		spotIDs: make([]int64, 0, len(moves)+len(removes)),
	}
	// A spot is either removed or moved, once: a second entry for it has no
	// defined meaning.
	seen := make(map[int64]bool, len(moves)+len(removes))
	takeSpot := func(id int64) *spotConflict {
		if id <= 0 {
			return bad("invalid spot id")
		}
		if seen[id] {
			return bad("duplicate spot id in batch")
		}
		seen[id] = true
		b.spotIDs = append(b.spotIDs, id)
		return nil
	}
	for _, s := range removes {
		if c := takeSpot(s.ID); c != nil {
			return spotBatch{}, c
		}
	}
	for _, s := range moves {
		if c := takeSpot(s.ID); c != nil {
			return spotBatch{}, c
		}
		geom, gok := normalizeGeometry(s.Geometry)
		if !gok {
			return spotBatch{}, bad("geometry is invalid or too large")
		}
		s.Geometry = geom
		b.updates = append(b.updates, s)
	}
	seenVehicle := make(map[int64]bool, len(places))
	for _, p := range places {
		if p.VehicleID <= 0 {
			return spotBatch{}, bad("vehicle_id is required")
		}
		if seenVehicle[p.VehicleID] {
			return spotBatch{}, bad("duplicate vehicle id in batch")
		}
		seenVehicle[p.VehicleID] = true
		geom, gok := normalizeGeometry(p.Geometry)
		if !gok {
			return spotBatch{}, bad("geometry is invalid or too large")
		}
		p.Geometry = geom
		p.Label = trim(p.Label)
		if !validNameLength(p.Label) {
			return spotBatch{}, bad("label is too long")
		}
		b.places = append(b.places, p)
		b.vehicleIDs = append(b.vehicleIDs, p.VehicleID)
	}
	return b, nil
}

// spotBatchResult is what a batch wrote: the placements and the new version of
// every moved spot (by spot id as a string, the JSON object key). With a shift,
// versions holds every spot of the hall and prevVersions the version each had
// before the shift.
type spotBatchResult struct {
	placed       []placedVehicle
	versions     map[string]time.Time
	prevVersions map[string]time.Time
}

// applySpotBatchTx writes a batch in the caller's transaction. The caller holds
// the hall lock (lockHallPlacements, or the layout save's row lock) and has
// checked the layout revision; rev is that revision. It locks every spot named
// (with a shift: every spot of the hall), then every vehicle on the named spots
// or to be placed, each in id order, and then runs removes, the checks of every
// move, the shift, the moves and places in that order. The moves are checked
// before the shift, against the versions the client saw. A refusal is a
// *spotConflict naming the entry; the caller rolls back.
func (h *Handler) applySpotBatchTx(ctx context.Context, tx pgx.Tx, r *http.Request, hallID int64, rev int, b spotBatch) (spotBatchResult, error) {
	res := spotBatchResult{placed: make([]placedVehicle, 0, len(b.places)), versions: make(map[string]time.Time, len(b.updates))}
	// Every spot named, in id order. hall_id: the batch moves and removes only
	// spots of ITS hall; another hall's id counts as missing. A shift moves all of
	// the hall's spots: all of them are locked, so none is written in between.
	// Every insert of a spot takes the hall lock this transaction holds, so the
	// set is complete until it commits.
	locked := make(map[int64]lockedSpot, len(b.spotIDs))
	rows, err := tx.Query(ctx,
		`SELECT id, label, geometry, updated_at FROM spots WHERE hall_id=$2 AND ($3 OR id = ANY($1)) ORDER BY id FOR UPDATE`,
		b.spotIDs, hallID, b.shift != nil)
	if err != nil {
		return res, err
	}
	for rows.Next() {
		var id int64
		s := lockedSpot{FromHall: hallID, ToHall: hallID, ToRev: rev}
		if err := rows.Scan(&id, &s.Label, &s.Geometry, &s.Version); err != nil {
			rows.Close()
			return res, err
		}
		locked[id] = s
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return res, err
	}
	// Then the vehicles on those spots and the ones to place, in id order. Who
	// stands where is read with the lock, for the occupant checks of the moves.
	occupant := make(map[int64]int64, len(b.spotIDs))
	rows, err = tx.Query(ctx,
		`SELECT id, spot_id FROM vehicles WHERE spot_id = ANY($1) OR id = ANY($2) ORDER BY id FOR NO KEY UPDATE`,
		b.spotIDs, b.vehicleIDs)
	if err != nil {
		return res, err
	}
	for rows.Next() {
		var id int64
		var on *int64
		if err := rows.Scan(&id, &on); err != nil {
			rows.Close()
			return res, err
		}
		if on != nil {
			occupant[*on] = id
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return res, err
	}

	for _, rm := range b.removes {
		s, ok := locked[rm.ID]
		if !ok {
			// Gone, or in another hall: not the spot the client decided to remove.
			return res, changedConflict("the spot is gone").naming("id", rm.ID)
		}
		expect := spotDeleteExpect{Version: rm.ExpectVersion, VehicleID: rm.VehicleID, Empty: rm.ExpectEmpty, Away: rm.ExpectAway, Placeable: rm.ExpectPlaceable}
		if err := h.removeSpotTx(ctx, tx, r, rm.ID, s, expect); err != nil {
			var c *spotConflict
			if errors.As(err, &c) {
				return res, c.naming("id", rm.ID)
			}
			return res, err
		}
	}
	away := map[int64]bool{}
	for _, u := range b.updates {
		if u.ExpectAway != nil {
			away[u.ID] = *u.ExpectAway
		}
		s, ok := locked[u.ID]
		if !ok {
			if u.ExpectVersion != nil || u.VehicleID != nil || u.ExpectEmpty {
				return res, changedConflict("the spot is gone").naming("id", u.ID)
			}
			return res, errBatchSpotMissing
		}
		if !versionMatches(u.ExpectVersion, s.Version) {
			return res, changedConflict("the spot was changed in the meantime").naming("id", u.ID)
		}
		var on *int64
		if v, ok := occupant[u.ID]; ok {
			on = &v
		}
		if !occupantMatches(u.VehicleID, u.ExpectEmpty, on) {
			return res, changedConflict("another vehicle stands on the spot by now").naming("id", u.ID)
		}
	}
	if err := checkAway(ctx, tx, away); err != nil {
		return res, err
	}
	if b.shift != nil {
		if err := h.shiftHallSpotsTx(ctx, tx, r, hallID, *b.shift, locked, &res); err != nil {
			return res, err
		}
	}
	for _, u := range b.updates {
		var v time.Time
		if err := tx.QueryRow(ctx,
			`UPDATE spots SET geometry=$1, updated_at=now() WHERE id=$2 AND hall_id=$3 RETURNING updated_at`,
			u.Geometry, u.ID, hallID).Scan(&v); err != nil {
			return res, err
		}
		res.versions[strconv.FormatInt(u.ID, 10)] = v
	}
	// After all moves: each spot the request moves explicitly, where it stands
	// now, against every other spot of the hall as it stands now (the other moved
	// ones included). A vehicle placed after the client loaded its plan changes
	// neither the layout revision nor the versions of the spots named. Spots only
	// translated by a shift keep their relative positions.
	for _, u := range b.updates {
		fp, err := storedSpotFootprint(ctx, tx, u.ID)
		if err != nil {
			return res, err
		}
		if taken, err := footprintOccupied(ctx, tx, hallID, u.ID, fp); err != nil {
			return res, err
		} else if taken {
			return res, (&spotConflict{status: http.StatusConflict, code: "occupied", msg: "another vehicle stands there by now"}).naming("id", u.ID)
		}
	}
	if len(b.updates) > 0 {
		// EIN Audit-Eintrag für alle Verschiebungen statt fünfzig einzelner: die
		// Anordnung ist EINE Handlung des Benutzers.
		ids := make([]any, 0, len(b.updates))
		for _, u := range b.updates {
			ids = append(ids, u.ID)
		}
		if err := h.auditChangeTx(ctx, tx, r, "update", "hall", hallID,
			fmt.Sprintf("%d Stellplätze angeordnet (Batch)", len(b.updates)),
			auditSnapshot(map[string]any{"spot_ids": ids, "count": len(b.updates)})); err != nil {
			return res, err
		}
	}
	// Places last: their overlap test sees the hall without the removed spots
	// and with the moved ones where they stand now.
	for _, p := range b.places {
		pv, err := h.placeVehicleTx(ctx, tx, r, hallID, p.VehicleID, p.Geometry, p.Label, p.removalUndo)
		if err != nil {
			var c *spotConflict
			if errors.As(err, &c) {
				if c.status == http.StatusNotFound {
					// A vehicle deleted since cannot be placed: a refusal like any
					// other, so the planner stops instead of retrying.
					c = &spotConflict{status: http.StatusConflict, code: "not_eligible", msg: "the vehicle is gone"}
				}
				return res, c.naming("vehicle_id", p.VehicleID)
			}
			return res, err
		}
		res.placed = append(res.placed, pv)
	}
	return res, nil
}

// mayEditLayout reports whether the caller holds a role the draft endpoints
// accept (admin or editor).
func mayEditLayout(r *http.Request) bool {
	u, ok := auth.UserFrom(r.Context())
	return ok && u != nil && (u.IsAdmin || u.Role == models.RoleEditor)
}

// shiftableCoord is the SQL condition that a geometry key holds a position the
// shift can move: a JSON number, or a string that spells a decimal number (the
// planner reads both).
func shiftableCoord(key string) string {
	return `(jsonb_typeof(geometry->'` + key + `') = 'number' OR (jsonb_typeof(geometry->'` + key + `') = 'string' AND trim(geometry->>'` + key + `') ~ '^[-+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?$'))`
}

// shiftHallSpotsTx moves every spot of the hall by the shift: x and y of its
// geometry (in decimal arithmetic, so 1.1 + 0.2 stays 1.3), and a new version,
// because the spot stands elsewhere in the stored frame. A geometry without
// x or y that is missing, or neither a JSON number nor a numeric string, refuses the whole
// shift: the spot would keep its place in the old frame. A numeric string is
// stored as a number afterwards. locked holds every spot of the hall with the
// version it had; res gets the new and the previous version of each.
func (h *Handler) shiftHallSpotsTx(ctx context.Context, tx pgx.Tx, r *http.Request, hallID int64, shift spotShift, locked map[int64]lockedSpot, res *spotBatchResult) error {
	res.prevVersions = make(map[string]time.Time, len(locked))
	for id, s := range locked {
		res.prevVersions[strconv.FormatInt(id, 10)] = s.Version
	}
	var stray *int64
	if err := tx.QueryRow(ctx,
		`SELECT min(id) FROM spots
		  WHERE hall_id = $1
		    AND (`+shiftableCoord("x")+` AND `+shiftableCoord("y")+`) IS NOT TRUE`, hallID).Scan(&stray); err != nil {
		return err
	}
	if stray != nil {
		c := changedConflict("a spot of this hall has no position the shift can move")
		c.field, c.fieldID = "id", *stray
		return c
	}
	rows, err := tx.Query(ctx,
		`UPDATE spots SET geometry = geometry || jsonb_build_object(
		            'x', trim(geometry->>'x')::numeric + $1::numeric,
		            'y', trim(geometry->>'y')::numeric + $2::numeric),
		        updated_at = now()
		  WHERE hall_id = $3
		 RETURNING id, updated_at`, shift.DX, shift.DY, hallID)
	if err != nil {
		return err
	}
	n := 0
	for rows.Next() {
		var id int64
		var v time.Time
		if err := rows.Scan(&id, &v); err != nil {
			rows.Close()
			return err
		}
		res.versions[strconv.FormatInt(id, 10)] = v
		n++
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	// One entry for the whole shift, as for an arrangement: one act of the user.
	return h.auditChangeTx(ctx, tx, r, "update", "hall", hallID,
		fmt.Sprintf("Ursprung verschoben: %d Stellplätze um %g | %g m", n, shift.DX, shift.DY),
		auditSnapshot(map[string]any{"dx": shift.DX, "dy": shift.DY, "count": n}))
}

// writeSpotBatchError answers a failed batch transaction and reports whether
// there was anything to answer: the refusal of an entry, a spot that is not in
// the hall (404), or a server error.
func writeSpotBatchError(w http.ResponseWriter, r *http.Request, err error, msg string) bool {
	var refused *spotConflict
	switch {
	case err == nil:
		return false
	case errors.As(err, &refused):
		refused.write(w)
	case errors.Is(err, errBatchSpotMissing):
		writeError(w, http.StatusNotFound, "spot not found in this hall")
	default:
		serverError(w, r, msg, err)
	}
	return true
}

// errBatchSpotMissing bricht die Batch-Transaktion ab, wenn eine id nicht zur
// Halle gehört — als Sentinel, damit der Handler 404 von echten Fehlern trennt.
var errBatchSpotMissing = errors.New("spot not in hall")
