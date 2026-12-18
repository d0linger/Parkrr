package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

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
	err := h.Pool.QueryRow(r.Context(), `DELETE FROM garages WHERE id=$1 RETURNING name`, id).Scan(&delName)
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

// ListHalls returns the halls of a garage with a derived spot count.
func (h *Handler) ListHalls(w http.ResponseWriter, r *http.Request) {
	garageID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	rows, err := h.Pool.Query(r.Context(),
		`SELECT h.id, h.garage_id, h.name, h.geometry, h.sort_order, h.created_at, h.updated_at, h.rev,
		        (SELECT count(*) FROM spots WHERE hall_id = h.id)
		   FROM halls h
		  WHERE h.garage_id = $1
		  ORDER BY h.sort_order, lower(h.name)`, garageID)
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
func (h *Handler) UpdateHall(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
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
	// The floor plan is a large opaque blob — a full before/after would drown the
	// trail, so record only THAT it changed alongside the readable fields.
	type hallAudit struct {
		Name        string `json:"name"`
		SortOrder   int    `json:"sort_order"`
		FloorPlanOf string `json:"floor_plan"`
	}
	// A layout save cannot change the name. The name read as "before" may be older
	// than the row lock (a rename that committed while this write waited), and the
	// trail must not put that rename down to this save.
	if req.Rev != nil {
		prevName = newName
	}
	changes := diffFields(
		hallAudit{Name: prevName, SortOrder: prevSort, FloorPlanOf: blobState(prevGeom)},
		hallAudit{Name: newName, SortOrder: req.SortOrder, FloorPlanOf: blobState(geom)})
	h.auditChange(r, "update", "hall", id, "updated hall "+newName, changes)
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rev": newRev})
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
// is, in particular geometry.park, which the classic planner rewrites without a
// new revision (SetHallParkArea): a full layout save from a plan loaded before
// that would put the older value back. Same revision check and answer as the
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
	err := h.Pool.QueryRow(r.Context(), `DELETE FROM halls WHERE id=$1 RETURNING name`, id).Scan(&delName)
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

// spotsOfHall loads a hall's spots with the Gefährt (if any) currently on each.
func (h *Handler) spotsOfHall(r *http.Request, hallID int64) ([]models.Spot, error) {
	rows, err := h.Pool.Query(r.Context(),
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
		        EXISTS (SELECT 1 FROM vehicle_pauses pz WHERE pz.vehicle_id = v.id AND NOT pz.ended AND pz.start_date <= CURRENT_DATE),
		        -- Hallenansicht: Kennzeichen für die Suche, Status und Vertragsende für
		        -- "Abholung in N Tagen", die laufende Ruhezeit für "Wieder da". Keine Beträge.
		        COALESCE(v.license_plate, ''), COALESCE(v.status, ''),
		        to_char(v.start_date, 'YYYY-MM-DD'), to_char(v.end_date, 'YYYY-MM-DD'),
		        (SELECT pz.id FROM vehicle_pauses pz WHERE pz.vehicle_id = v.id AND NOT pz.ended AND pz.start_date <= CURRENT_DATE ORDER BY pz.start_date DESC, pz.id DESC LIMIT 1)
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
		if err := rows.Scan(&s.ID, &s.HallID, &s.Label, &s.Geometry, &s.CreatedAt, &s.UpdatedAt,
			&vehID, &vehLabel, &vehType, &personID, &personName,
			&s.LengthM, &s.WidthM, &s.HeightM, &s.WeightT, &s.NeedsPower, &s.PlannerSymbol, &s.PhotoID, &s.Away,
			&s.LicensePlate, &s.VehicleStatus, &s.StartDate, &s.EndDate, &s.PauseID); err != nil {
			return nil, err
		}
		if vehID != nil {
			s.VehicleID = vehID
			s.VehicleLabel = derefStr(vehLabel, "")
			s.VehicleType = derefStr(vehType, "")
			s.PersonID = personID
			s.PersonName = derefStr(personName, "")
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
	err := h.Pool.QueryRow(r.Context(),
		`SELECT h.id, h.garage_id, h.name, h.geometry, h.sort_order, h.created_at, h.updated_at, g.name,
		        h.rev, h.draft_geometry IS NOT NULL, h.draft_by, h.draft_by_name, h.draft_at, h.draft_base_rev
		   FROM halls h JOIN garages g ON g.id = h.garage_id
		  WHERE h.id=$1`, id,
	).Scan(&hl.ID, &hl.GarageID, &hl.Name, &hl.Geometry, &hl.SortOrder, &hl.CreatedAt, &hl.UpdatedAt, &garageName,
		&hl.Rev, &hasDraft, &draftBy, &draftName, &draftAt, &draftBase)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if hasDraft {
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
	spots, err := h.spotsOfHall(r, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"hall":        hl,
		"garage_name": garageName,
		"spots":       spots,
	})
}

type spotRequest struct {
	Label    string          `json:"label"`
	Geometry json.RawMessage `json:"geometry"`
	// HallRev, when present, is the revision of the hall's layout the client
	// checked the position against (the previous planner sends it). The write then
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
	var q rowQuerier = h.Pool
	var tx pgx.Tx
	if req.HallRev != nil {
		// With a layout revision the insert runs under the hall lock, so that no
		// layout save slips in between the comparison and the write.
		var err error
		if tx, err = h.Pool.Begin(ctx); err != nil {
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
		q = tx
	}
	var s models.Spot
	err := q.QueryRow(ctx,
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
	if tx != nil {
		if err := tx.Commit(ctx); err != nil {
			writeError(w, http.StatusInternalServerError, "could not create spot")
			return
		}
	}
	h.auditCreated(r, "spot", s.ID, "created spot "+s.Label,
		map[string]any{"label": s.Label, "hall_id": s.HallID})
	writeJSON(w, http.StatusCreated, s)
}

// UpdateSpot edits a spot's label and geometry (editor).
func (h *Handler) UpdateSpot(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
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
	var q rowQuerier = h.Pool
	var tx pgx.Tx
	if req.HallRev != nil {
		// With a layout revision the write runs under the locks of a move (hall
		// before spot), so that no layout save slips in between the comparison and
		// the write.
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
		q = tx
	}
	var prevLabel string
	var prevGeom []byte
	err := q.QueryRow(ctx,
		`WITH prev AS (SELECT label, geometry FROM spots WHERE id=$3)
		 UPDATE spots SET label=$1, geometry=$2, updated_at=now() WHERE id=$3
		 RETURNING (SELECT label FROM prev), (SELECT geometry FROM prev)`,
		req.Label, geom, id).Scan(&prevLabel, &prevGeom)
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
		if err := tx.Commit(ctx); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update spot")
			return
		}
	}
	// Geometry is an opaque blob — record its state, not the payload (as for halls).
	h.auditChange(r, "update", "spot", id, "updated spot "+req.Label, diffFields(
		map[string]any{"label": prevLabel, "geometry": blobState(prevGeom)},
		map[string]any{"label": req.Label, "geometry": blobState(geom)}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// spotDeleteExpect is what a client believes about the spot it deletes, from the
// query of DELETE /api/spots/{id}: expect_version (the spot's version as the
// plan or a move gave it) and vehicle_id or expect_empty=1 (who stands on it).
// Undo of a placement sends them, so it does not take away a placement another
// operator has moved or re-assigned since. hall_rev is the layout revision of the
// spot's hall the client decided against: the previous planner's auto-arrange
// sends it, so a delete does not go through when the batch it prepares would be
// refused for a layout that changed.
type spotDeleteExpect struct {
	Version   *time.Time
	VehicleID *int64
	Empty     bool
	HallRev   *int
}

func (e spotDeleteExpect) any() bool {
	return e.Version != nil || e.VehicleID != nil || e.Empty || e.HallRev != nil
}

// parseSpotDeleteExpect reads the preconditions; ok is false for a value that
// cannot be read. An unreadable precondition must not count as none, and a key
// that is there with a blank value is one: only a query without any of the
// four keys asks for an unconditional delete.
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
	if expect.Version != nil && !expect.Version.Equal(locked.Version) {
		writeConflict(w, "changed", "the spot was moved again in the meantime")
		return
	}
	// Assigning a vehicle writes the vehicle, not the spot: the version alone
	// does not notice another occupant.
	var vehicleID *int64
	err = tx.QueryRow(ctx, `SELECT id FROM vehicles WHERE spot_id=$1 FOR UPDATE`, id).Scan(&vehicleID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	if !occupantMatches(expect.VehicleID, expect.Empty, vehicleID) {
		writeConflict(w, "changed", "another vehicle stands on the spot by now")
		return
	}
	// The hall row is locked, so its revision is the one this delete commits under.
	if layoutMoved(w, expect.HallRev, locked.ToRev) {
		return
	}
	// A vehicle that is "kurz weg" returns to this spot. Version and occupant do
	// not show that, and the delete would clear the pause's reference to it.
	if held, err := pauseHoldsSpot(ctx, tx, id, nil); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	} else if held {
		writeConflict(w, "changed", "a paused vehicle returns to this spot")
		return
	}
	if _, err := tx.Exec(ctx, `DELETE FROM spots WHERE id=$1`, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	if err := h.auditDeletedTx(ctx, tx, r, "spot", id, "deleted spot "+locked.Label,
		map[string]any{"label": locked.Label, "hall_id": locked.FromHall}); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete spot")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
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
}

// AssignSpotVehicle places a Gefährt on a spot (editor). The link is 1:1: the
// partial unique index rejects a second Gefährt on the same spot (409). Moving a
// Gefährt that already stands elsewhere simply frees its previous spot.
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
	// Guard the spot's existence explicitly so a bad spot id is a clean 404 rather
	// than a silent no-op (the UPDATE targets the vehicle, not the spot).
	var exists bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM spots WHERE id=$1)`, spotID).Scan(&exists); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	if !exists {
		writeError(w, http.StatusNotFound, "spot not found")
		return
	}
	ct, err := h.Pool.Exec(r.Context(),
		`UPDATE vehicles SET spot_id=$1, updated_at=now() WHERE id=$2`, spotID, req.VehicleID)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "this spot is already occupied")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not assign vehicle")
		return
	}
	if ct.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "vehicle not found")
		return
	}
	// Who stood here before? Claiming nil would assert the spot was empty even when
	// another Gefaehrt was displaced by this assignment.
	var prevOccupant *int64
	_ = h.Pool.QueryRow(r.Context(),
		`SELECT id FROM vehicles WHERE spot_id=$1 AND id <> $2`, spotID, req.VehicleID).Scan(&prevOccupant)
	h.auditChange(r, "update", "spot", spotID, "assigned vehicle to spot",
		diffFields(map[string]any{"vehicle_id": prevOccupant}, map[string]any{"vehicle_id": req.VehicleID}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// UnassignSpotVehicle frees whichever Gefährt currently stands on the spot (editor).
func (h *Handler) UnassignSpotVehicle(w http.ResponseWriter, r *http.Request) {
	spotID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// RETURNING names which Gefährt was freed; "freed spot" alone loses that.
	var freed []int64
	rows, err := h.Pool.Query(r.Context(),
		`UPDATE vehicles SET spot_id=NULL, updated_at=now() WHERE spot_id=$1 RETURNING id`, spotID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not unassign vehicle")
		return
	}
	for rows.Next() {
		var vid int64
		if rows.Scan(&vid) == nil {
			freed = append(freed, vid)
		}
	}
	rows.Close()
	if rows.Err() != nil {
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
		        v.needs_power, to_char(v.end_date, 'YYYY-MM-DD'),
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
			&uv.LengthM, &uv.WidthM, &uv.HeightM, &uv.WeightT, &uv.NeedsPower, &uv.EndDate,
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
// the hall's spots FOR SHARE, keeps this write out until it is committed.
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
	ctx := r.Context()
	write := func(tx pgx.Tx) error {
		// The spot is locked before the vehicle, as a move and the delete of a spot
		// lock them. Which spot that is, is read without a lock and checked again
		// once the vehicle row is locked.
		var spotID, pSpot *int64
		var l0, w0 *float64
		if err := tx.QueryRow(ctx, `SELECT spot_id, length_m, width_m FROM vehicles WHERE id=$1`, id).Scan(&spotID, &l0, &w0); err != nil {
			return err
		}
		if spotID != nil && !(sameDim(l0, req.LengthM) && sameDim(w0, req.WidthM)) {
			if _, err := tx.Exec(ctx, `UPDATE spots SET updated_at=now() WHERE id=$1`, *spotID); err != nil {
				return err
			}
		}
		var pL, pW, pH, pT *float64
		err := tx.QueryRow(ctx,
			`WITH prev AS (SELECT id, spot_id, length_m, width_m, height_m, weight_t FROM vehicles WHERE id=$5 FOR UPDATE)
			 UPDATE vehicles v SET length_m=$1, width_m=$2, height_m=$3, weight_t=$4, updated_at=now()
			 FROM prev WHERE v.id=prev.id RETURNING prev.spot_id, prev.length_m, prev.width_m, prev.height_m, prev.weight_t`,
			req.LengthM, req.WidthM, req.HeightM, req.WeightT, id).Scan(&pSpot, &pL, &pW, &pH, &pT)
		if err != nil {
			return err
		}
		if (pSpot == nil) != (spotID == nil) || (pSpot != nil && *pSpot != *spotID) || !sameDim(pL, l0) || !sameDim(pW, w0) {
			return errVehicleMovedOn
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
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "vehicle not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not update dimensions")
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// BatchUpdateSpotGeometry schreibt die Geometrie VIELER Stellplätze einer Halle in
// EINER Transaktion (Hundert 74). Das Auto-Anordnen schickte bisher je Stellplatz
// einen eigenen PUT: fünfzig Gefährte = fünfzig Requests, fünfzig Audit-Zeilen,
// und ein Abbruch in der Mitte hinterließ eine halb angeordnete Halle. Hier gilt
// alles-oder-nichts — genau das, was eine berechnete Anordnung braucht.
//
// Bewusst NUR Geometrie, keine Labels: das Anordnen benennt nichts um, und ohne
// Label-Schreiben kann der Batch nicht in die Hallen-Eindeutigkeit
// (uq_spots_hall_label) laufen. Einzel-Umbenennungen bleiben bei UpdateSpot.
func (h *Handler) BatchUpdateSpotGeometry(w http.ResponseWriter, r *http.Request) {
	hallID, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req struct {
		Spots []struct {
			ID       int64           `json:"id"`
			Geometry json.RawMessage `json:"geometry"`
		} `json:"spots"`
		// HallRev: der Grundriss-Stand, gegen den der Client die Positionen geprüft
		// hat (optional). Weicht er vom Stand der Halle ab, wird nichts geschrieben.
		HallRev *int `json:"hall_rev"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if len(req.Spots) == 0 {
		writeError(w, http.StatusBadRequest, "spots is empty")
		return
	}
	// Dieselbe Obergrenze wie maxWallTemplates-artige Deckel anderswo: der Batch
	// ist für EINE Halle gedacht, nicht als Massen-Schreib-API.
	const maxBatchSpots = 500
	if len(req.Spots) > maxBatchSpots {
		writeError(w, http.StatusBadRequest, "too many spots in one batch")
		return
	}
	type upd struct {
		id   int64
		geom json.RawMessage
	}
	updates := make([]upd, 0, len(req.Spots))
	seen := make(map[int64]bool, len(req.Spots))
	for _, s := range req.Spots {
		if s.ID <= 0 {
			writeError(w, http.StatusBadRequest, "invalid spot id")
			return
		}
		if seen[s.ID] {
			writeError(w, http.StatusBadRequest, "duplicate spot id in batch")
			return
		}
		seen[s.ID] = true
		geom, gok := normalizeGeometry(s.Geometry)
		if !gok {
			writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
			return
		}
		updates = append(updates, upd{id: s.ID, geom: geom})
	}

	var missing []int64
	var hallRev int
	txErr := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		if req.HallRev != nil {
			// Halle zuerst sperren (vor den Plätzen, wie jeder Schreiber): solange
			// die Sperre steht, kann kein Grundriss dazwischen gespeichert werden.
			// Alle Plätze des Batches gehören zu dieser Halle (hall_id unten).
			rev, found, err := lockHallPlacements(r.Context(), tx, hallID)
			if err != nil {
				return err
			}
			if !found {
				return errBatchSpotMissing
			}
			if hallRev = rev; rev != *req.HallRev {
				return errBatchLayoutMoved
			}
		}
		for _, u := range updates {
			// hall_id in der WHERE-Klausel: der Batch darf nur Plätze SEINER Halle
			// bewegen — eine fremde id ist "nicht gefunden", nicht "auch erledigt".
			ct, err := tx.Exec(r.Context(),
				`UPDATE spots SET geometry=$1, updated_at=now() WHERE id=$2 AND hall_id=$3`,
				u.geom, u.id, hallID)
			if err != nil {
				return err
			}
			if ct.RowsAffected() == 0 {
				missing = append(missing, u.id)
			}
		}
		if len(missing) > 0 {
			// Alles-oder-nichts: ein Rollback statt einer halb angewandten Anordnung.
			return errBatchSpotMissing
		}
		// EIN Audit-Eintrag für den ganzen Batch statt fünfzig einzelner: die
		// Anordnung ist EINE Handlung des Benutzers.
		ids := make([]any, 0, len(updates))
		for _, u := range updates {
			ids = append(ids, u.id)
		}
		return h.auditChangeTx(r.Context(), tx, r, "update", "hall", hallID,
			fmt.Sprintf("%d Stellplätze angeordnet (Batch)", len(updates)),
			auditSnapshot(map[string]any{"spot_ids": ids, "count": len(updates)}))
	})
	switch {
	case errors.Is(txErr, errBatchLayoutMoved):
		layoutMoved(w, req.HallRev, hallRev)
		return
	case errors.Is(txErr, errBatchSpotMissing):
		writeError(w, http.StatusNotFound, "spot not found in this hall")
		return
	case txErr != nil:
		serverError(w, r, "could not update spots", txErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": len(updates)})
}

// errBatchSpotMissing bricht die Batch-Transaktion ab, wenn eine id nicht zur
// Halle gehört — als Sentinel, damit der Handler 404 von echten Fehlern trennt.
var errBatchSpotMissing = errors.New("spot not in hall")

// errBatchLayoutMoved bricht die Batch-Transaktion ab, wenn der Client gegen
// einen anderen Grundriss-Stand geprüft hat als den, der jetzt gilt.
var errBatchLayoutMoved = errors.New("hall layout moved")
