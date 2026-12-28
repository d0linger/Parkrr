package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/usermsg"
)

// Physical overlap of placements, checked on the server when the Hallenansicht
// places or moves a Gefährt. The browser runs the same test on the plan it has
// loaded (checkPlacement in plan-core.js); two operators on the same plan each
// pass it, so the write repeats it against what is stored now.
//
// Only vehicle against vehicle is tested here. Floor outline, walls, blocking
// areas and the spacing buffer stay with the browser: they belong to the layout,
// which this write does not change.

// footprint is a placement as the plan draws it: the box x, y, w, h (meters, not
// rotated) turned by rot degrees about its center.
type footprint struct {
	X, Y, W, H, Rot float64
}

// spotFootprintOf reads a spot geometry the way parseHall in plan-core.js does:
// a missing position is 1/1, a missing size is the vehicle's length and width or
// the default of its type, a missing rotation is 0.
func spotFootprintOf(geometry []byte, length, width *float64, typ string) footprint {
	var g map[string]json.RawMessage
	if json.Unmarshal(geometry, &g) != nil {
		g = nil
	}
	foot := catFoot(typ)
	lw, ww := foot[0], foot[1]
	if length != nil && *length != 0 {
		lw = *length
	}
	if width != nil && *width != 0 {
		ww = *width
	}
	return footprint{
		X: jsNum(g["x"], 1), Y: jsNum(g["y"], 1),
		W: jsNum(g["w"], lw), H: jsNum(g["h"], ww),
		Rot: jsNum(g["rot"], 0),
	}
}

// quad returns the four corners (quad in plan-core.js).
func (f footprint) quad() [4][2]float64 {
	cx, cy := f.X+f.W/2, f.Y+f.H/2
	r := f.Rot * math.Pi / 180
	cos, sin := math.Cos(r), math.Sin(r)
	pts := [4][2]float64{{f.X, f.Y}, {f.X + f.W, f.Y}, {f.X + f.W, f.Y + f.H}, {f.X, f.Y + f.H}}
	for i, p := range pts {
		dx, dy := p[0]-cx, p[1]-cy
		pts[i] = [2]float64{cx + dx*cos - dy*sin, cy + dx*sin + dy*cos}
	}
	return pts
}

// overlapTolerance: two footprints overlap only when they reach more than 1 cm
// into each other, so vehicles standing flush pass (eps of quadsOverlap in
// plan-core.js).
const overlapTolerance = 0.01

// footprintsOverlap is the separating-axis test for two rotated rectangles.
func footprintsOverlap(a, b footprint) bool {
	qa, qb := a.quad(), b.quad()
	for _, q := range [2][4][2]float64{qa, qb} {
		for i := range q {
			p, n := q[i], q[(i+1)%4]
			nx, ny := -(n[1] - p[1]), n[0]-p[0]
			minA, maxA := project(qa, nx, ny)
			minB, maxB := project(qb, nx, ny)
			l := math.Hypot(nx, ny)
			if l == 0 {
				l = 1
			}
			if maxA-minB <= overlapTolerance*l || maxB-minA <= overlapTolerance*l {
				return false
			}
		}
	}
	return true
}

func project(q [4][2]float64, nx, ny float64) (lo, hi float64) {
	lo, hi = math.Inf(1), math.Inf(-1)
	for _, p := range q {
		d := p[0]*nx + p[1]*ny
		lo, hi = math.Min(lo, d), math.Max(hi, d)
	}
	return lo, hi
}

// brief is the footprint as one short text for the audit trail.
func (f footprint) brief() string {
	n := func(v float64) string { return strconv.FormatFloat(math.Round(v*100)/100, 'f', -1, 64) }
	return "x " + n(f.X) + " · y " + n(f.Y) + " · " + n(f.W) + " × " + n(f.H) + " m · " + n(f.Rot) + "°"
}

// lockHallPlacements takes the lock that serializes placing and moving in one
// hall, so that the overlap test and the write see the same spots. NO KEY UPDATE:
// inserting a spot (a foreign-key check on the hall row) is not held up by it.
// The default sizes of the tariffs stand still with it (holdTariffs).
// It returns the revision of the hall's layout, which cannot change while the
// lock is held: every layout write updates the hall row. Reports false when the
// hall does not exist.
func lockHallPlacements(ctx context.Context, tx pgx.Tx, hallID int64) (rev int, found bool, err error) {
	err = tx.QueryRow(ctx, `SELECT rev FROM halls WHERE id=$1 FOR NO KEY UPDATE`, hallID).Scan(&rev)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err == nil {
		err = holdTariffs(ctx, tx)
	}
	return rev, err == nil, err
}

// holdTariffs keeps the default sizes of the tariffs there are as they are until the caller
// commits. A vehicle or a spot without a size of its own takes them, so whatever compares a size
// or looks for an overlap rests on them. So does whatever takes a price from them. All of them, in id order and before any vehicle, as the
// indexation locks them; whoever changes a tariff never waits for a hall. SHARE: writers in
// other halls do not wait for each other. A tariff added after this is not held, nor can it be:
// the vehicle that was given it may be locked by then. Its size changed in that moment counts
// like one changed right after the commit.
func holdTariffs(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `SELECT 1 FROM categories ORDER BY id FOR SHARE`)
	return err
}

// layoutMoved answers 409 layout_changed and reports true when the client
// computed its position against another revision of the hall's layout than the
// one that stands now: a wall published since may cut the position off. Without
// hallRev (a client that does not send it) nothing is compared.
func layoutMoved(w http.ResponseWriter, hallRev *int, rev int) bool {
	c := layoutConflict(hallRev, rev)
	if c == nil {
		return false
	}
	c.write(w)
	return true
}

// layoutConflict is layoutMoved for a step inside a larger write: nil when the
// client named no revision or the one that stands.
func layoutConflict(hallRev *int, rev int) *spotConflict {
	if hallRev == nil || *hallRev == rev {
		return nil
	}
	return &spotConflict{status: http.StatusConflict, code: "layout_changed", msg: "the hall layout was changed in the meantime", rev: &rev}
}

// spotConflict is a refused step of a spot write: a precondition the client
// sent no longer holds, or the thing it names is gone. Steps that run inside a
// larger transaction return it as their error, so the caller can roll back and
// answer for the entry that failed (field and fieldID, e.g. "id" or
// "vehicle_id").
type spotConflict struct {
	status  int
	code    string // machine code; empty for a plain error answer
	msg     string
	rev     *int // the hall's layout revision, for layout_changed
	field   string
	fieldID int64
}

func (c *spotConflict) Error() string { return c.msg }

// naming returns the conflict with the batch entry it belongs to.
func (c *spotConflict) naming(field string, id int64) *spotConflict {
	n := *c
	n.field, n.fieldID = field, id
	return &n
}

// write answers the conflict: {"error", "code"?, "rev"?, <field>?}.
func (c *spotConflict) write(w http.ResponseWriter) {
	body := map[string]any{"error": usermsg.German(c.msg)}
	if c.code != "" {
		body["code"] = c.code
	}
	if c.rev != nil {
		body["rev"] = *c.rev
	}
	if c.field != "" {
		body[c.field] = c.fieldID
	}
	writeJSON(w, c.status, body)
}

// changedConflict: the spot is no longer the one the client saw.
func changedConflict(msg string) *spotConflict {
	return &spotConflict{status: http.StatusConflict, code: "changed", msg: msg}
}

// versionMatches compares the version a client sent (the spot's updated_at as
// the plan or its own last write gave it) with the stored one. Without a
// version nothing is compared.
func versionMatches(want *time.Time, got time.Time) bool {
	return want == nil || want.Equal(got)
}

// footprintOccupied reports whether cand overlaps another spot of the hall.
// selfSpot (0 for a new placement) is the spot being moved and is not compared
// with itself. A spot without a vehicle counts too: the plan shows it and the
// browser tests against it.
func footprintOccupied(ctx context.Context, tx pgx.Tx, hallID, selfSpot int64, cand footprint) (bool, error) {
	rows, err := tx.Query(ctx,
		`SELECT s.geometry,
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(cat.name, '')
		   FROM spots s
		   LEFT JOIN vehicles   v   ON v.spot_id = s.id
		   LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE s.hall_id = $1 AND s.id <> $2`, hallID, selfSpot)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var geom []byte
		var length, width *float64
		var typ string
		if err := rows.Scan(&geom, &length, &width, &typ); err != nil {
			return false, err
		}
		if footprintsOverlap(cand, spotFootprintOf(geom, length, width, typ)) {
			return true, nil
		}
	}
	return false, rows.Err()
}

// freeSpotLabel returns base, or base with a counter when a spot of the hall
// already carries it. Collecting a Gefährt frees its spot but leaves the spot in
// the plan; placing the same Gefährt again must not fail on that spot's label
// (uq_spots_hall_label, case-insensitive). Every candidate fits the label limit
// of a spot edit (maxNameLen bytes): an unused base that fits stays as it is, a
// counter takes its room from the end of the base, cut at a character boundary.
// Call it under lockHallPlacements.
func freeSpotLabel(ctx context.Context, tx pgx.Tx, hallID int64, base string) (string, error) {
	const most = 500
	candidates := make([]string, 0, most)
	candidates = append(candidates, cutLabel(base, maxNameLen))
	for n := 2; n <= most; n++ {
		suffix := " (" + strconv.Itoa(n) + ")"
		candidates = append(candidates, cutLabel(base, maxNameLen-len(suffix))+suffix)
	}
	var label string
	// lower() as the unique index compares, so the check matches what it refuses.
	err := tx.QueryRow(ctx,
		`SELECT c.label
		   FROM unnest($2::text[]) WITH ORDINALITY AS c(label, n)
		  WHERE NOT EXISTS (SELECT 1 FROM spots s WHERE s.hall_id = $1 AND lower(s.label) = lower(c.label))
		  ORDER BY c.n LIMIT 1`, hallID, candidates).Scan(&label)
	if errors.Is(err, pgx.ErrNoRows) {
		// Every candidate is taken: the insert then answers with the label conflict.
		return candidates[0], nil
	}
	return label, err
}

// cutLabel shortens s to at most n bytes without splitting a character, and
// drops the blanks the cut leaves at the end.
func cutLabel(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return strings.TrimRight(s[:n], " ")
}

// storedSpotFootprint is a spot's footprint as the plan draws it now: its stored
// geometry, sized by its own w/h or else its vehicle's dimensions or category
// defaults, as footprintOccupied reads the other spots.
func storedSpotFootprint(ctx context.Context, tx pgx.Tx, spotID int64) (footprint, error) {
	var geom []byte
	var length, width *float64
	var typ string
	err := tx.QueryRow(ctx,
		`SELECT s.geometry,
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(cat.name, '')
		   FROM spots s
		   LEFT JOIN vehicles   v   ON v.spot_id = s.id
		   LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE s.id = $1`, spotID).Scan(&geom, &length, &width, &typ)
	if err != nil {
		return footprint{}, err
	}
	return spotFootprintOf(geom, length, width, typ), nil
}

// vehicleSizeOnPlan is how large the plan draws a vehicle that is put on it now: its own
// length and width, else its tariff's, else its type's (spotFootprintOf). The caller
// holds the vehicle and the tariffs.
func vehicleSizeOnPlan(ctx context.Context, tx pgx.Tx, vehicleID int64) (length, width float64, err error) {
	var l, w *float64
	var typ string
	if err := tx.QueryRow(ctx,
		`SELECT COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m), COALESCE(cat.name, '')
		   FROM vehicles v LEFT JOIN categories cat ON cat.id = v.category_id
		  WHERE v.id = $1`, vehicleID).Scan(&l, &w, &typ); err != nil {
		return 0, 0, err
	}
	fp := spotFootprintOf(nil, l, w, typ)
	return fp.W, fp.H, nil
}

// sameToCentimeter compares two lengths as precisely as they are stored.
func sameToCentimeter(a, b float64) bool { return math.Round(a*100) == math.Round(b*100) }

// hasOwnSize reports whether a spot geometry stores its width and length; a spot
// without them is drawn with its vehicle's dimensions (spotFootprintOf).
func hasOwnSize(geometry []byte) bool {
	var g map[string]json.RawMessage
	if json.Unmarshal(geometry, &g) != nil {
		return false
	}
	return !math.IsNaN(jsNum(g["w"], math.NaN())) && !math.IsNaN(jsNum(g["h"], math.NaN()))
}

// errSpotCovers: a write left a spot's footprint over another spot of its hall.
var errSpotCovers = &spotConflict{status: http.StatusConflict, code: "occupied", msg: "another vehicle stands there by now"}

// spotStaysClear is the overlap check of every write that can change a spot's
// footprint (its geometry, or the vehicle a spot without a size of its own is
// drawn with): before is the footprint read before the write, under the same
// locks. An unchanged footprint is not checked again, so a status edit of a spot
// that already overlaps is not refused; a changed one must overlap no other spot
// of the hall as this transaction sees them.
func spotStaysClear(ctx context.Context, tx pgx.Tx, hallID, spotID int64, before footprint) (bool, error) {
	after, err := storedSpotFootprint(ctx, tx, spotID)
	if err != nil || after == before {
		return err == nil, err
	}
	taken, err := footprintOccupied(ctx, tx, hallID, spotID, after)
	return !taken, err
}
