package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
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
	// HallRev, when present, is the revision of the hall's layout the position was
	// computed against; the placement is refused when the layout is another by now.
	HallRev *int `json:"hall_rev"`
	// SpotsSeen, when present, are the spots of the hall the position was worked out for
	// (spotsAsSeen): another vehicle in the way by now does not only take the place, it can
	// also block the way out the client promised.
	SpotsSeen *[]seenSpot `json:"spots_seen"`
	removalUndo
}

// vehicleSize is a vehicle's size (its own, else the category's) as a client saw it.
type vehicleSize struct {
	LengthM *float64 `json:"length_m"`
	WidthM  *float64 `json:"width_m"`
}

// conflict refuses a vehicle measured anew since: it would stand on a spot of its former
// size. nil when the size is the same or the client named none.
func (s *vehicleSize) conflict(length, width *float64) *spotConflict {
	if s == nil || (sameDim(s.LengthM, length) && sameDim(s.WidthM, width)) {
		return nil
	}
	return errResized
}

var errResized = &spotConflict{status: http.StatusConflict, code: "resized", msg: "the vehicle has another size by now"}

// placeableConflict is why a vehicle cannot be put on the plan, or nil. The list of unplaced
// vehicles leaves these out, but the plan in the browser may be older.
func placeableConflict(archived bool, status string, spotID *int64) *spotConflict {
	if archived {
		return &spotConflict{status: http.StatusConflict, code: "not_eligible", msg: "an archived vehicle cannot be placed"}
	}
	if !placeableStatus(status) {
		return &spotConflict{status: http.StatusConflict, code: "not_eligible", msg: "a collected or canceled vehicle cannot be placed"}
	}
	if spotID != nil {
		return &spotConflict{status: http.StatusConflict, code: "already_placed", msg: "this vehicle already stands on a spot"}
	}
	return nil
}

// removalUndo makes a placement the Undo of one removal. It is refused (409 "changed")
// once the vehicle is no longer as that removal left it.
type removalUndo struct {
	// UndoOfSpot, when present, is the spot the vehicle was taken from. It has to be the
	// last one the vehicle stood on still. Every placement creates a new spot, so a later
	// placement and removal of the same vehicle by someone else names another spot, and
	// the Undo does not restore the superseded position.
	UndoOfSpot *int64 `json:"undo_of_spot"`
	// ExpectSize, when present, is the size the geometry was made for: the vehicle's as the
	// plan showed it. It applies without an Undo as well.
	ExpectSize *vehicleSize `json:"expect_size"`
}

// lastLeftSpot reports whether spotID is the spot the vehicle stood on last and
// has left (spot_occupancy_history, kept by a trigger on vehicles.spot_id). The
// caller holds the vehicle row FOR UPDATE.
func lastLeftSpot(ctx context.Context, tx pgx.Tx, vehicleID, spotID int64) (bool, error) {
	var last int64
	var ended bool
	err := tx.QueryRow(ctx,
		`SELECT spot_id, ended_at IS NOT NULL FROM spot_occupancy_history
		  WHERE vehicle_id=$1 ORDER BY id DESC LIMIT 1`, vehicleID).Scan(&last, &ended)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil && ended && last == spotID, err
}

// spotLabelFor is the hall-unique label of a placement: the vehicle's display
// label plus its id, as the old planner writes it. The label part gives way so
// that the whole stays within what a spot edit accepts (maxNameLen bytes): a
// label of umlauts is longer in bytes than in characters.
func spotLabelFor(label string, vehicleID int64) string {
	r := []rune(label)
	if len(r) > 70 {
		r = r[:70]
	}
	id := " #" + strconv.FormatInt(vehicleID, 10)
	return cutLabel(string(r), maxNameLen-len(id)) + id
}

// writeConflict answers 409 with a machine code next to the message. The
// Hallenansicht maps the code to its own text and reloads the plan.
func writeConflict(w http.ResponseWriter, code, msg string) {
	writeJSON(w, http.StatusConflict, map[string]any{"error": msg, "code": code})
}

// placeableStatus: a Gefährt that is stored or reserved may stand in the plan.
// A collected one stays unarchived while it is unpaid, but it is gone from the hall.
func placeableStatus(status string) bool {
	return status == models.StatusStored || status == models.StatusReserved
}

// PlaceVehicle puts an unplaced Gefährt on a hall floor: POST /api/halls/{id}/placements.
// It refuses a vehicle that is archived, collected or cancelled, one that already
// stands somewhere, and a footprint that overlaps another spot of the hall.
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
	if !validSpotsSeen(req.SpotsSeen) {
		writeError(w, http.StatusBadRequest, "spots_seen is invalid or too large")
		return
	}
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Hall first, then the vehicle: MoveSpot takes the hall before any vehicle too.
	rev, found, err := lockHallPlacements(ctx, tx, hallID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "hall not found")
		return
	}
	if layoutMoved(w, req.HallRev, rev) {
		return
	}
	if c, err := spotsSeenConflict(ctx, tx, hallID, req.SpotsSeen); err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	} else if c != nil {
		c.write(w)
		return
	}
	placed, err := h.placeVehicleTx(ctx, tx, r, hallID, req.VehicleID, geom, "", req.removalUndo)
	var refused *spotConflict
	if errors.As(err, &refused) {
		refused.write(w)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not place vehicle")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": placed.ID, "label": placed.Label, "hall_id": hallID, "version": placed.Version})
}

// placedVehicle is one placement as the answer names it. Version is the new
// spot's updated_at, as a move answers it: Undo of the placement sends it back,
// so it does not delete a spot moved since.
type placedVehicle struct {
	VehicleID int64     `json:"vehicle_id"`
	ID        int64     `json:"id"`
	Label     string    `json:"label"`
	Version   time.Time `json:"version"`
}

// placeVehicleTx creates a spot with geom in the hall and links the vehicle to
// it, with every check of a placement: the vehicle may stand in the plan, stands
// nowhere yet, and the footprint overlaps no spot of the hall as this
// transaction sees them. base is the spot's label before freeSpotLabel makes it
// unique; empty means the vehicle's own (spotLabelFor). undo binds the placement to
// the removal it takes back. The caller holds the hall
// lock (lockHallPlacements) and has checked the layout revision. A refusal is a
// *spotConflict; nothing of it is written, but a database error may have aborted
// the transaction.
func (h *Handler) placeVehicleTx(ctx context.Context, tx pgx.Tx, r *http.Request, hallID, vehicleID int64, geom json.RawMessage, base string, undo removalUndo) (placedVehicle, error) {
	p := placedVehicle{VehicleID: vehicleID}
	var label, status, typ string
	var archived bool
	var spotID *int64
	var length, width *float64
	err := tx.QueryRow(ctx,
		`SELECT COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'), v.archived, v.spot_id, v.status,
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m), COALESCE(cat.name, '')
		   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE v.id = $1 FOR NO KEY UPDATE OF v`, vehicleID).Scan(&label, &archived, &spotID, &status, &length, &width, &typ)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, &spotConflict{status: http.StatusNotFound, msg: "vehicle not found"}
	}
	if err != nil {
		return p, err
	}
	if undo.UndoOfSpot != nil {
		if same, err := lastLeftSpot(ctx, tx, vehicleID, *undo.UndoOfSpot); err != nil {
			return p, err
		} else if !same {
			return p, changedConflict("the vehicle was placed or removed again since")
		}
	}
	if c := placeableConflict(archived, status, spotID); c != nil {
		return p, c
	}
	if c := undo.ExpectSize.conflict(length, width); c != nil {
		return p, c
	}
	if taken, err := footprintOccupied(ctx, tx, hallID, 0, spotFootprintOf(geom, length, width, typ)); err != nil {
		return p, err
	} else if taken {
		return p, &spotConflict{status: http.StatusConflict, code: "occupied", msg: "another vehicle stands there by now"}
	}
	if base == "" {
		base = spotLabelFor(label, vehicleID)
	}
	if p.Label, err = freeSpotLabel(ctx, tx, hallID, base); err != nil {
		return p, err
	}
	err = tx.QueryRow(ctx,
		`INSERT INTO spots (hall_id, label, geometry) VALUES ($1,$2,$3) RETURNING id, updated_at`,
		hallID, p.Label, geom).Scan(&p.ID, &p.Version)
	switch {
	case err == nil:
	case isForeignKeyViolation(err):
		return p, &spotConflict{status: http.StatusNotFound, msg: "hall not found"}
	case isUniqueViolation(err):
		return p, &spotConflict{status: http.StatusConflict, msg: "a spot with that label already exists in this hall"}
	default:
		return p, err
	}
	if _, err := tx.Exec(ctx, `UPDATE vehicles SET spot_id=$1, updated_at=now() WHERE id=$2`, p.ID, vehicleID); err != nil {
		return p, err
	}
	err = h.auditChangeTx(ctx, tx, r, "create", "spot", p.ID, "placed vehicle on spot "+p.Label,
		map[string]any{"hall_id": hallID, "vehicle_id": vehicleID, "label": p.Label})
	return p, err
}

// spotExpect is the geometry a client believes a spot has. Undo of a move sends
// what that move wrote, so it reverses only that move.
type spotExpect struct {
	X   *float64 `json:"x"`
	Y   *float64 `json:"y"`
	W   *float64 `json:"w"`
	H   *float64 `json:"h"`
	Rot *float64 `json:"rot"`
}

// matches compares the fields the client named with the stored geometry. A
// stored rotation that is missing counts as 0, as the plan draws it.
func (e spotExpect) matches(geometry []byte) bool {
	var g map[string]json.RawMessage
	if json.Unmarshal(geometry, &g) != nil {
		g = nil
	}
	same := func(want *float64, key string, missing float64) bool {
		return want == nil || math.Abs(jsNum(g[key], missing)-*want) < 1e-6
	}
	nan := math.NaN()
	return same(e.X, "x", nan) && same(e.Y, "y", nan) && same(e.W, "w", nan) && same(e.H, "h", nan) && same(e.Rot, "rot", 0)
}

type moveRequest struct {
	HallID   int64           `json:"hall_id"`
	Geometry json.RawMessage `json:"geometry"`
	// Expect, when present, makes the move conditional on the spot's stored geometry.
	Expect *spotExpect `json:"expect"`
	// ExpectVersion, when present, makes the move conditional on the spot's last
	// write: the "version" a move answered with. Unlike Expect it also notices a
	// spot that was moved away and back to the same coordinates.
	ExpectVersion *time.Time `json:"expect_version"`
	// VehicleID, when present, is the vehicle the client believes stands on the
	// spot. Assigning another vehicle to a spot writes the vehicle, not the spot,
	// so the version alone does not notice it.
	VehicleID *int64 `json:"vehicle_id"`
	// ExpectEmpty says the client believes no vehicle stands on the spot. Leaving
	// out VehicleID cannot say that: previous clients leave it out for any spot.
	ExpectEmpty bool `json:"expect_empty"`
	// HallRev, when present, is the layout revision of the target hall the new
	// position was computed against.
	HallRev *int `json:"hall_rev"`
	// ExpectAway: whether the client saw the vehicle as "kurz weg" (checkAway).
	ExpectAway *bool `json:"expect_away"`
}

// errSpotGone: the spot vanished, or stands in another hall, between reading its
// hall and locking it.
var errSpotGone = errors.New("spot gone")

// lockedSpot is a spot as a move finds it once its halls and the spot itself are
// locked: the hall it stands in, the hall it goes to (the same one for a move
// within the hall) with that hall's layout revision, and the spot's last write.
type lockedSpot struct {
	FromHall, ToHall int64
	ToRev            int
	Label            string
	Geometry         []byte
	Version          time.Time
}

// lockSpotInHalls takes the locks of a move in the order every writer uses: the
// hall rows first (two of them in id order for a move into another hall), then
// the spot. Deleting a hall locks the hall and then, through the cascade, its
// spots; taking the spot first could deadlock with that. toHall <= 0 means the
// spot's own hall. The spot's hall is read without a lock to know which hall to
// lock, and checked again once the spot is locked.
func lockSpotInHalls(ctx context.Context, tx pgx.Tx, spotID, toHall int64) (lockedSpot, error) {
	var s lockedSpot
	if err := tx.QueryRow(ctx, `SELECT hall_id FROM spots WHERE id=$1`, spotID).Scan(&s.FromHall); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			err = errSpotGone
		}
		return s, err
	}
	s.ToHall = toHall
	if s.ToHall <= 0 {
		s.ToHall = s.FromHall
	}
	halls := []int64{s.FromHall}
	if s.ToHall < s.FromHall {
		halls = []int64{s.ToHall, s.FromHall}
	} else if s.ToHall > s.FromHall {
		halls = []int64{s.FromHall, s.ToHall}
	}
	for _, hallID := range halls {
		rev, found, err := lockHallPlacements(ctx, tx, hallID)
		if err != nil {
			return s, err
		}
		if !found {
			// Without its hall the spot is gone as well (cascade).
			if hallID == s.FromHall {
				return s, errSpotGone
			}
			return s, errHallGone
		}
		if hallID == s.ToHall {
			s.ToRev = rev
		}
	}
	var hallNow int64
	err := tx.QueryRow(ctx, `SELECT hall_id, label, geometry, updated_at FROM spots WHERE id=$1 FOR UPDATE`, spotID).
		Scan(&hallNow, &s.Label, &s.Geometry, &s.Version)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && hallNow != s.FromHall) {
		err = errSpotGone
	}
	return s, err
}

// occupantMatches compares who a client believes stands on a spot with who does
// (nil: nobody). A client that names neither a vehicle nor an empty spot did not
// ask. One that names both contradicts itself and matches nothing.
func occupantMatches(wantVehicle *int64, wantEmpty bool, got *int64) bool {
	if wantEmpty && got != nil {
		return false
	}
	return wantVehicle == nil || (got != nil && *got == *wantVehicle)
}

// occupantConflict locks the vehicle standing on a spot the caller has locked
// (hall, then spot, then this vehicle) and compares it with who the client
// believes stands there (occupantMatches). Assigning or freeing a vehicle writes
// the vehicle, not the spot: the spot's version alone does not notice it, and
// without the vehicle lock an unassign could slip in before the write commits.
// nil when the occupant is the expected one or the client named none.
func occupantConflict(ctx context.Context, tx pgx.Tx, spotID int64, wantVehicle *int64, wantEmpty bool) (*spotConflict, error) {
	var vehicleID *int64
	err := tx.QueryRow(ctx, `SELECT id FROM vehicles WHERE spot_id=$1 FOR NO KEY UPDATE`, spotID).Scan(&vehicleID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if !occupantMatches(wantVehicle, wantEmpty, vehicleID) {
		return changedConflict("another vehicle stands on the spot by now"), nil
	}
	return nil, nil
}

// pauseHoldsSpot reports whether a running "Kurz weg" gave this spot up and
// still names it as the place its vehicle returns to (vehicle_pauses.prev_spot_id).
// Deleting the spot clears that reference (ON DELETE SET NULL), and "Ist zurück"
// could no longer put the vehicle back. The pause of the vehicle that stands on
// the spot counts too: put back on it while "kurz weg", it still returns there
// once it has left. The caller holds the spot FOR UPDATE, which a new reference
// to it waits for.
func pauseHoldsSpot(ctx context.Context, tx pgx.Tx, spotID int64) (bool, error) {
	var held bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM vehicle_pauses WHERE prev_spot_id=$1 AND NOT ended)`,
		spotID).Scan(&held)
	return held, err
}

// errHallGone: the target hall of a move does not exist.
var errHallGone = errors.New("hall gone")

// MoveSpot changes where a placement stands: POST /api/spots/{id}/move.
//
// Within the hall only the geometry changes. Into another hall the placement
// becomes a NEW spot there and the old one is removed, so the occupancy history
// (a trigger on vehicles.spot_id) closes the stay in the old hall and opens one
// in the new hall instead of rewriting the past. The old spot stays, empty, while
// a running pause names it as the place to return to.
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

	locked, err := lockSpotInHalls(ctx, tx, spotID, req.HallID)
	fromHall, toHall, label, prevGeom := locked.FromHall, locked.ToHall, locked.Label, locked.Geometry
	switch {
	case errors.Is(err, errSpotGone):
		writeError(w, http.StatusNotFound, "spot not found")
		return
	case errors.Is(err, errHallGone):
		writeError(w, http.StatusNotFound, "hall not found")
		return
	case err != nil:
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	if (req.Expect != nil && !req.Expect.matches(prevGeom)) ||
		!versionMatches(req.ExpectVersion, locked.Version) {
		writeConflict(w, "changed", "the spot was moved again in the meantime")
		return
	}
	// The vehicle on the spot: its size stands in for a geometry without one, and
	// a move into another hall takes it along.
	var vehicleID *int64
	var length, width *float64
	var typ string
	err = tx.QueryRow(ctx,
		`SELECT v.id, COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m), COALESCE(cat.name, '')
		   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE v.spot_id=$1 FOR UPDATE OF v`, spotID).Scan(&vehicleID, &length, &width, &typ)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	// Another vehicle, or none, stands here by now: the client would move something
	// it never showed. The spot's version stays the same through that.
	if !occupantMatches(req.VehicleID, req.ExpectEmpty, vehicleID) {
		writeConflict(w, "changed", "another vehicle stands on the spot by now")
		return
	}
	if req.ExpectAway != nil {
		var refused *spotConflict
		if err := checkAway(ctx, tx, map[int64]bool{spotID: *req.ExpectAway}); errors.As(err, &refused) {
			refused.write(w)
			return
		} else if err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
	}
	if layoutMoved(w, req.HallRev, locked.ToRev) {
		return
	}
	before := spotFootprintOf(prevGeom, length, width, typ)
	after := spotFootprintOf(geom, length, width, typ)
	if taken, err := footprintOccupied(ctx, tx, toHall, spotID, after); err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	} else if taken {
		writeConflict(w, "occupied", "another vehicle stands there by now")
		return
	}
	resultID := spotID
	// version names this write of the spot: updated_at, which every write of a
	// spot's geometry sets (this one, UpdateSpot, BatchUpdateSpotGeometry, and the
	// insert of a new spot).
	var version time.Time
	var changes map[string]any
	if toHall == fromHall {
		if err := tx.QueryRow(ctx, `UPDATE spots SET geometry=$1, updated_at=now() WHERE id=$2 RETURNING updated_at`, geom, spotID).Scan(&version); err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
		// Hall and spot stay the same; what changed is where the spot stands.
		changes = diffFields(map[string]any{"geometry": before.brief()}, map[string]any{"geometry": after.brief()})
	} else {
		// A freed spot of an earlier stay may still carry this label in the target hall.
		newLabel, err := freeSpotLabel(ctx, tx, toHall, label)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
		err = tx.QueryRow(ctx,
			`INSERT INTO spots (hall_id, label, geometry) VALUES ($1,$2,$3) RETURNING id, updated_at`, toHall, newLabel, geom).Scan(&resultID, &version)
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
		// A vehicle that is "kurz weg" gave this spot up and comes back to it: the
		// spot was only lent to the one moving on.
		held, err := pauseHoldsSpot(ctx, tx, spotID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
		// A kept spot without dimensions of its own showed its vehicle's footprint
		// and is a different spot without it: a review that saw it is out of date.
		leave := `DELETE FROM spots WHERE id=$1`
		if held {
			leave = `UPDATE spots SET updated_at=now() WHERE id=$1`
		}
		if _, err := tx.Exec(ctx, leave, spotID); err != nil {
			writeError(w, http.StatusInternalServerError, "could not move spot")
			return
		}
		changes = diffFields(map[string]any{"hall_id": fromHall, "spot_id": spotID, "label": label},
			map[string]any{"hall_id": toHall, "spot_id": resultID, "label": newLabel})
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "spot", resultID, "moved spot "+label, changes); err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not move spot")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": resultID, "hall_id": toHall, "version": version})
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
	// SeenAt is the draft this tab knows: the "at" it last loaded or got back from
	// its own last save, absent when it knows of no stored draft. A write is refused
	// when the stored draft is another one by now: saved from a second tab,
	// discarded, applied, or (with Take) changed after the takeover was confirmed.
	SeenAt *time.Time `json:"seen_at"`
}

// storedDraft is what a hall row says about its draft, read under the row lock.
type storedDraft struct {
	Has    bool
	By     *int64
	ByName string
	At     *time.Time
}

// foreignTo reports whether the draft belongs to somebody other than the actor.
func (d storedDraft) foreignTo(actorID int64) bool {
	return d.Has && d.By != nil && *d.By != actorID
}

// seenAs reports whether seen names the stored draft: its timestamp, or nothing
// when there is no draft.
func (d storedDraft) seenAs(seen *time.Time) bool {
	if !d.Has || d.At == nil {
		return seen == nil
	}
	return seen != nil && d.At.Equal(*seen)
}

// refuses answers the 409 of a draft write that must not go through and reports
// true: draft_foreign when another user holds the draft and the request does not
// take it over, draft_changed when the stored draft is not the one the tab knows.
func (d storedDraft) refuses(w http.ResponseWriter, actorID int64, take bool, seen *time.Time) bool {
	if d.foreignTo(actorID) && !take {
		writeDraftConflict(w, "draft_foreign", "another user holds the draft of this hall", d)
		return true
	}
	if !d.seenAs(seen) {
		writeDraftConflict(w, "draft_changed", "the draft was changed in the meantime", d)
		return true
	}
	return false
}

// writeDraftConflict answers 409 and names the draft that stands in the way, so
// the editor can show whose it is and offer the takeover of exactly that one.
// "at" is null when no draft is stored any more.
func writeDraftConflict(w http.ResponseWriter, code, msg string, d storedDraft) {
	body := map[string]any{"error": msg, "code": code, "by_name": "", "at": nil}
	if d.Has {
		body["by_name"] = d.ByName
		if d.At != nil {
			body["at"] = *d.At
		}
	}
	writeJSON(w, http.StatusConflict, body)
}

// SaveHallDraft stores the editor's working copy: PUT /api/halls/{id}/draft.
// It never touches the live geometry. The draft belongs to whoever started it;
// another user gets 409 and the holder's name unless they explicitly take over.
// Every save names the draft its tab knows (seen_at) and replaces only that one:
// a second tab of the same user, or a takeover confirmed for a draft that was
// changed or discarded since, gets 409 instead of overwriting.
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
	var cur storedDraft
	err = tx.QueryRow(ctx, `SELECT draft_geometry IS NOT NULL, draft_by, draft_by_name, draft_at FROM halls WHERE id=$1 FOR UPDATE`, id).
		Scan(&cur.Has, &cur.By, &cur.ByName, &cur.At)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	foreign := cur.foreignTo(actorID)
	if cur.refuses(w, actorID, req.Take, req.SeenAt) {
		return
	}
	// base_rev names the live layout the editor had loaded when it wrote this. An
	// editor that stays open keeps sending the revision it started from; one that
	// was reopened after the live layout changed asked its user first.
	var at time.Time
	if err := tx.QueryRow(ctx,
		`UPDATE halls SET draft_geometry=$1, draft_by=$2, draft_by_name=$3, draft_at=now(), draft_base_rev=$4
		  WHERE id=$5 RETURNING draft_at`, geom, actorID, actorName, req.BaseRev, id).Scan(&at); err != nil {
		writeError(w, http.StatusInternalServerError, "could not save draft")
		return
	}
	// Only the start and a takeover are worth a trail entry; the autosaves in
	// between change nothing anyone else sees.
	if !cur.Has || foreign {
		summary := "started layout draft"
		if foreign {
			summary = "took over layout draft from " + cur.ByName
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
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "at": at})
}

// DiscardHallDraft throws the draft away: DELETE /api/halls/{id}/draft.
// Only the holder's own draft, and only the one the tab knows (?seen_at=): one
// that another user took over, or that a second tab saved again in the meantime,
// stays, and the request is answered with 409.
func (h *Handler) DiscardHallDraft(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var seenAt *time.Time
	if v := r.URL.Query().Get("seen_at"); v != "" {
		t, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "seen_at is not a timestamp")
			return
		}
		seenAt = &t
	}
	actorID, _ := actorFrom(r)
	ctx := r.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not discard draft")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var cur storedDraft
	err = tx.QueryRow(ctx, `SELECT draft_geometry IS NOT NULL, draft_by, draft_by_name, draft_at FROM halls WHERE id=$1 FOR UPDATE`, id).
		Scan(&cur.Has, &cur.By, &cur.ByName, &cur.At)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not discard draft")
		return
	}
	if cur.refuses(w, actorID, false, seenAt) {
		return
	}
	if cur.Has {
		if _, err := tx.Exec(ctx,
			`UPDATE halls SET draft_geometry=NULL, draft_by=NULL, draft_by_name='', draft_at=NULL, draft_base_rev=NULL
			  WHERE id=$1`, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not discard draft")
			return
		}
		// In the same transaction as the removal: a discarded draft without its
		// trail entry could not be explained afterwards.
		if err := h.auditChangeTx(ctx, tx, r, "update", "hall", id, "discarded layout draft", nil); err != nil {
			writeError(w, http.StatusInternalServerError, "could not discard draft")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not discard draft")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type applyDraftRequest struct {
	// Geometry is what the editor shows right now; it replaces the stored draft so
	// that "Übernehmen" publishes exactly what was checked on screen.
	Geometry json.RawMessage `json:"geometry"`
	Rev      int             `json:"rev"`
	// SeenAt as in draftRequest: absent when the tab knows of no stored draft.
	SeenAt *time.Time `json:"seen_at"`
	// SpotsSeen names every spot of the hall in the plan the editor's review of
	// affected vehicles used, each with its version (updated_at as the plan gives
	// it). Absent: nothing is compared. An empty list says the editor saw no spots.
	SpotsSeen *[]seenSpot `json:"spots_seen"`
}

// seenSpot is one spot as the editor's plan carried it: its version and, from
// current clients, the footprint the plan drew (x, y, w, h, rot, sizes resolved
// from the vehicle or its category where the spot stores none). A spot without a
// size of its own changes its footprint when its vehicle leaves, is collected or
// moves to another hall, none of which writes the spot: the version alone would
// not notice, the footprint does.
type seenSpot struct {
	ID      int64     `json:"id"`
	Version time.Time `json:"version"`
	X       *float64  `json:"x"`
	Y       *float64  `json:"y"`
	W       *float64  `json:"w"`
	H       *float64  `json:"h"`
	Rot     *float64  `json:"rot"`
	// Occupant, when present, is who stands there and what decides whether they stay when
	// the hall is rearranged. None of it changes the version of the spot.
	Occupant *spotOccupant `json:"occupant"`
}

// spotOccupant is what a rearrangement (rearrange in plan-core.js) reads of a spot besides its
// position, as spotsOfHall delivers it. VehicleID is 0 on an empty spot.
type spotOccupant struct {
	VehicleID  int64 `json:"vehicle_id"`
	NeedsPower bool  `json:"needs_power"`
	Away       bool  `json:"away"`
	Held       bool  `json:"held"`
	Closed     bool  `json:"closed"`
}

// maxSeenSpots bounds spots_seen. No hall holds anywhere near this many spots; a
// longer list is not a plan.
const maxSeenSpots = 5000

// sameFootprint compares a footprint the plan drew with the one the spot has now,
// to the centimeter the plan rounds to (rotation to half a degree). Fields the
// client left out are not compared.
func (s seenSpot) sameFootprint(f footprint) bool {
	near := func(want *float64, got, tol float64) bool { return want == nil || math.Abs(*want-got) < tol }
	return near(s.X, f.X, 0.006) && near(s.Y, f.Y, 0.006) && near(s.W, f.W, 0.006) && near(s.H, f.H, 0.006) && near(s.Rot, f.Rot, 0.5)
}

// validSpotsSeen: no list, or one that can be a plan. A spot named twice is none.
func validSpotsSeen(seen *[]seenSpot) bool {
	if seen == nil {
		return true
	}
	ids := make(map[int64]bool, len(*seen))
	for _, s := range *seen {
		ids[s.ID] = true
	}
	return len(*seen) <= maxSeenSpots && len(ids) == len(*seen)
}

// lockHallPlanShared keeps the plan of a hall as it is until the caller commits, against the
// writes that do not lock the hall: FOR SHARE on the spots keeps out a plain update or delete
// of a spot, FOR SHARE on the vehicles standing on them a collection or reassignment that
// would change a footprint drawn with the vehicle's size. The caller holds the hall row FOR
// UPDATE. Hall, spots, then vehicles, as every writer locks.
func lockHallPlanShared(ctx context.Context, tx pgx.Tx, hallID int64) error {
	if err := lockHallSpotsShared(ctx, tx, hallID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx,
		`SELECT 1 FROM vehicles WHERE spot_id IN (SELECT id FROM spots WHERE hall_id=$1) ORDER BY id FOR SHARE`, hallID)
	return err
}

func lockHallSpotsShared(ctx context.Context, tx pgx.Tx, hallID int64) error {
	_, err := tx.Exec(ctx, `SELECT 1 FROM spots WHERE hall_id=$1 ORDER BY id FOR SHARE`, hallID)
	return err
}

// lockHallVehicles locks every vehicle that stands in the hall, or has a place kept there, and
// the ones named, in one go in id order: two steps could lock them out of that order. The caller
// holds the hall lock and then takes the spots first.
func lockHallVehicles(ctx context.Context, tx pgx.Tx, hallID int64, named []int64) error {
	if err := lockHallSpotsShared(ctx, tx, hallID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx,
		`WITH here AS (SELECT id FROM spots WHERE hall_id=$1)
		 SELECT 1 FROM vehicles
		  WHERE spot_id IN (SELECT id FROM here) OR id = ANY($2)
		     OR id IN (SELECT vehicle_id FROM vehicle_pauses WHERE NOT ended AND prev_spot_id IN (SELECT id FROM here))
		  ORDER BY id FOR NO KEY UPDATE`, hallID, named)
	return err
}

// spotsSeenConflict refuses unless the hall holds exactly the spots the client saw, each with
// the same last write and, where the client sent them, the same footprint and occupant. nil when it does or
// the client named none. The caller holds the hall lock, which keeps out placing and moving;
// the spots are locked here as well, against the writes that do not take the hall. So what was
// compared still stands when the caller commits. That goes for the occupants where the caller
// holds the vehicles (lockHallVehicles): a pause locks its vehicle too.
func spotsSeenConflict(ctx context.Context, tx pgx.Tx, hallID int64, seen *[]seenSpot) (*spotConflict, error) {
	if seen == nil {
		return nil, nil
	}
	if err := lockHallSpotsShared(ctx, tx, hallID); err != nil {
		return nil, err
	}
	want := make(map[int64]seenSpot, len(*seen))
	for _, s := range *seen {
		want[s.ID] = s
	}
	rows, err := tx.Query(ctx,
		`SELECT s.id, s.updated_at, s.geometry,
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(cat.name, ''),
		        COALESCE(v.id, 0), COALESCE(v.needs_power, false), `+spotAwaySQL+`, `+spotHeldSQL+`,
		        COALESCE(v.archived, false), COALESCE(v.status, '')
		   FROM spots s
		   LEFT JOIN vehicles   v   ON v.spot_id = s.id
		   LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE s.hall_id = $1`, hallID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	same, n := true, 0
	for rows.Next() {
		var id int64
		var version time.Time
		var geom []byte
		var length, width *float64
		var typ, status string
		var archived bool
		var now spotOccupant
		if err := rows.Scan(&id, &version, &geom, &length, &width, &typ,
			&now.VehicleID, &now.NeedsPower, &now.Away, &now.Held, &archived, &status); err != nil {
			return nil, err
		}
		now.Closed = now.VehicleID != 0 && (archived || !placeableStatus(status))
		n++
		if v, ok := want[id]; !ok || !v.Version.Equal(version) || !v.sameFootprint(spotFootprintOf(geom, length, width, typ)) ||
			(v.Occupant != nil && *v.Occupant != now) {
			same = false
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if !same || n != len(want) {
		return &spotConflict{status: http.StatusConflict, code: "spots_changed", msg: "vehicles were placed or moved in the meantime"}, nil
	}
	return nil, nil
}

// ApplyHallDraft publishes the draft as the live layout: POST /api/halls/{id}/draft/apply.
// rev must be the live revision the editor last saw; otherwise the layout changed
// in the meantime and the request is answered with 409 and the current revision.
// A stored draft that another user holds by now, or that is not the one this tab
// knows (seen_at), is neither published over nor cleared: 409 as well.
// spots_seen binds the publication to the vehicle positions the editor's review
// showed: a placement or move since then answers 409 "spots_changed", because a
// wall through a position nobody was warned about is not an accepted conflict.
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
	// A layout is a JSON object with something in it, however it is spelled:
	// "{ }" is as empty as "{}" and would publish a hall without a floor.
	var layout map[string]json.RawMessage
	if !ok || json.Unmarshal(geom, &layout) != nil || len(layout) == 0 {
		writeError(w, http.StatusBadRequest, "geometry is invalid or too large")
		return
	}
	if !validSpotsSeen(req.SpotsSeen) {
		writeError(w, http.StatusBadRequest, "spots_seen is invalid or too large")
		return
	}
	actorID, _ := actorFrom(r)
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
	var cur storedDraft
	if err := tx.QueryRow(ctx,
		`SELECT rev, name, geometry, draft_geometry IS NOT NULL, draft_by, draft_by_name, draft_at
		   FROM halls WHERE id=$1 FOR UPDATE`, id).Scan(&rev, &name, &prevGeom, &cur.Has, &cur.By, &cur.ByName, &cur.At); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	if cur.refuses(w, actorID, false, req.SeenAt) {
		return
	}
	if rev != req.Rev {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "the hall layout was changed in the meantime", "rev": rev})
		return
	}
	if req.SpotsSeen != nil {
		if err := lockHallPlanShared(ctx, tx, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not apply draft")
			return
		}
		if c, err := spotsSeenConflict(ctx, tx, id, req.SpotsSeen); err != nil {
			writeError(w, http.StatusInternalServerError, "could not apply draft")
			return
		} else if c != nil {
			c.write(w)
			return
		}
	}
	// geometry.park is not part of what the editor edits: the classic planner
	// derives it and stores it without a new revision (SetHallParkArea). The
	// editor's snapshot may carry an older value or none, so the stored one stays.
	var newGeom []byte
	if err := tx.QueryRow(ctx,
		`UPDATE halls SET geometry = CASE WHEN jsonb_typeof(geometry->'park') = 'number'
		                                 THEN jsonb_set($1::jsonb, '{park}', geometry->'park')
		                                 ELSE $1::jsonb END,
		        rev=rev+1, updated_at=now(),
		        draft_geometry=NULL, draft_by=NULL, draft_by_name='', draft_at=NULL, draft_base_rev=NULL
		  WHERE id=$2 RETURNING geometry`, geom, id).Scan(&newGeom); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	type hallAudit struct {
		FloorPlanOf string `json:"floor_plan"`
		Rev         int    `json:"rev"`
	}
	if err := h.auditChangeTx(ctx, tx, r, "update", "hall", id, "applied layout draft to hall "+name,
		diffFields(hallAudit{FloorPlanOf: blobState(prevGeom), Rev: rev}, hallAudit{FloorPlanOf: blobState(newGeom), Rev: rev + 1})); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not apply draft")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rev": rev + 1})
}
