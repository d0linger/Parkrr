package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

// A client sends every spot write with what it was based on: the
// spot's version, the layout revision, who stands on the spot. The server
// refuses a write whose basis is gone, and the auto-arrange is one request.

// planSpotVersion is a spot's version as GET /api/halls/{id}/plan gives it.
func planSpotVersion(t *testing.T, h *Handler, hall, spot int64) string {
	t.Helper()
	var plan struct {
		Spots []struct {
			ID        int64  `json:"id"`
			UpdatedAt string `json:"updated_at"`
		} `json:"spots"`
	}
	w := callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", strconv.FormatInt(hall, 10), "")
	if err := json.Unmarshal(w.Body.Bytes(), &plan); err != nil {
		t.Fatal(err)
	}
	for _, s := range plan.Spots {
		if s.ID == spot && s.UpdatedAt != "" {
			return s.UpdatedAt
		}
	}
	t.Fatalf("plan does not carry spot %d with updated_at", spot)
	return ""
}

func wantConflict(t *testing.T, what string, w *httptest.ResponseRecorder, code string) map[string]any {
	t.Helper()
	var body map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if w.Code != http.StatusConflict || body["code"] != code {
		t.Fatalf("%s: %d %s, want 409 %s", what, w.Code, w.Body.String(), code)
	}
	return body
}

func answerVersion(t *testing.T, what string, w *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Version string `json:"version"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &body) != nil || body.Version == "" {
		t.Fatalf("%s: %d %s, want 200 with a version", what, w.Code, w.Body.String())
	}
	return body.Version
}

func spotX(t *testing.T, h *Handler, spot int64) float64 {
	t.Helper()
	var x float64
	if err := h.Pool.QueryRow(context.Background(), `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x); err != nil {
		t.Fatal(err)
	}
	return x
}

func TestUpdateSpotExpectVersion(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Version", `{"Wm":20}`)
	spot := testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	id := strconv.FormatInt(spot, 10)
	update := func(x int, extra string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", id,
			`{"label":"A","geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0}`+extra+`}`)
	}
	seen := planSpotVersion(t, h, hall, spot)
	// Someone else moves the spot: an edit based on the old version is refused.
	if c := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", id, `{"geometry":{"x":3,"y":1,"w":2,"h":5,"rot":0}}`).Code; c != http.StatusOK {
		t.Fatalf("foreign move: %d", c)
	}
	wantConflict(t, "update of a stale version", update(5, `,"expect_version":"`+seen+`","hall_rev":0`), "changed")
	if x := spotX(t, h, spot); x != 3 {
		t.Fatalf("refused update wrote x %v, want 3", x)
	}
	// hall_rev comes first.
	seen = planSpotVersion(t, h, hall, spot)
	wantConflict(t, "update against an old layout", update(5, `,"expect_version":"`+seen+`","hall_rev":7`), "layout_changed")
	// Current: written, and the answer is the version the plan shows next.
	v := answerVersion(t, "update of the current version", update(5, `,"expect_version":"`+seen+`","hall_rev":0`))
	if v == seen || v != planSpotVersion(t, h, hall, spot) || spotX(t, h, spot) != 5 {
		t.Fatalf("after the update: version %s (before %s, plan %s), x %v", v, seen, planSpotVersion(t, h, hall, spot), spotX(t, h, spot))
	}
	// Without a version, as before, and the answer still names the version.
	if got := answerVersion(t, "update without version", update(6, ``)); got != planSpotVersion(t, h, hall, spot) {
		t.Fatalf("update without version answered %s, plan has %s", got, planSpotVersion(t, h, hall, spot))
	}
	if c := update(6, `,"expect_version":"gestern"`).Code; c != http.StatusBadRequest {
		t.Fatalf("unreadable version: %d, want 400", c)
	}
}

func TestAssignSpotVehiclePreconditions(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Verknüpfen", `{"Wm":20}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	spot := testSpot(t, h, hall, "L1", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	id := strconv.FormatInt(spot, 10)
	link := func(vid int64, extra string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", id,
			`{"vehicle_id":`+strconv.FormatInt(vid, 10)+extra+`}`)
	}
	occupant := func() *int64 {
		t.Helper()
		var v *int64
		err := h.Pool.QueryRow(ctx, `SELECT id FROM vehicles WHERE spot_id=$1`, spot).Scan(&v)
		if err != nil && !strings.Contains(err.Error(), "no rows") {
			t.Fatal(err)
		}
		return v
	}
	seen := planSpotVersion(t, h, hall, spot)
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", strconv.FormatInt(hall, 10), `{"name":"Verknüpfen","geometry":{"Wm":21},"rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("layout save: %d", c)
	}
	wantConflict(t, "link against an old layout", link(vidA, `,"hall_rev":0,"expect_version":"`+seen+`","expect_empty":true`), "layout_changed")
	if occupant() != nil {
		t.Fatal("refused link placed the vehicle")
	}
	// Someone else moves the spot.
	if c := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", id, `{"geometry":{"x":3,"y":1,"w":2,"h":5,"rot":0}}`).Code; c != http.StatusOK {
		t.Fatalf("foreign move: %d", c)
	}
	wantConflict(t, "link of a stale version", link(vidA, `,"hall_rev":1,"expect_version":"`+seen+`","expect_empty":true`), "changed")
	if occupant() != nil {
		t.Fatal("refused link placed the vehicle")
	}
	seen = planSpotVersion(t, h, hall, spot)
	v := answerVersion(t, "link of the current version", link(vidA, `,"hall_rev":1,"expect_version":"`+seen+`","expect_empty":true`))
	if o := occupant(); o == nil || *o != vidA {
		t.Fatalf("after the link: occupant %v, want %d", o, vidA)
	}
	// The occupant changed: so did the version.
	if v == seen || v != planSpotVersion(t, h, hall, spot) {
		t.Fatalf("link answered version %s (before %s, plan %s)", v, seen, planSpotVersion(t, h, hall, spot))
	}
	// Another link that believes the spot empty, against the current version.
	wantConflict(t, "link expecting an empty spot that is taken", link(vidB, `,"hall_rev":1,"expect_version":"`+v+`","expect_empty":true`), "changed")
	if o := occupant(); o == nil || *o != vidA {
		t.Fatalf("refused link changed the occupant: %v", o)
	}
	// Without preconditions as before: the occupied spot is a 409 without code.
	if w := link(vidB, ``); w.Code != http.StatusConflict || strings.Contains(w.Body.String(), `"code"`) {
		t.Fatalf("link onto an occupied spot: %d %s", w.Code, w.Body.String())
	}
	if c := link(999999999, ``).Code; c != http.StatusNotFound {
		t.Fatalf("link of an unknown vehicle: %d, want 404", c)
	}
}

// batchFixture: a hall with a spot a paused vehicle returns to (held), a spot
// with vehicle A on it (taken), a free spot (free) and an unplaced vehicle B.
type batchFixture struct {
	hall, held, taken, free, vidA, vidB int64
}

func newBatchFixture(t *testing.T, h *Handler) batchFixture {
	t.Helper()
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	f := batchFixture{hall: testHall(t, h, garage, "Anordnen", `{"Wm":40}`)}
	_, f.vidA, _ = seasonFixture(t, h, "")
	_, f.vidB, _ = seasonFixture(t, h, "")
	_, paused, _ := seasonFixture(t, h, "")
	f.held = testSpot(t, h, f.hall, "H", `{"x":30,"y":1,"w":2,"h":5,"rot":0}`)
	f.taken = testSpot(t, h, f.hall, "T", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	f.free = testSpot(t, h, f.hall, "F", `{"x":10,"y":1,"w":2,"h":5,"rot":0}`)
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, f.taken, f.vidA); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO vehicle_pauses (vehicle_id, start_date, until, ended, prev_spot_id) VALUES ($1, current_date, current_date + 7, false, $2)`, paused, f.held); err != nil {
		t.Fatal(err)
	}
	return f
}

// state is everything a batch may write in the hall: spots with geometry and
// version, and where vehicles A and B stand.
func (f batchFixture) state(t *testing.T, h *Handler) string {
	t.Helper()
	var s string
	if err := h.Pool.QueryRow(context.Background(),
		`SELECT COALESCE(string_agg(id||':'||label||':'||geometry::text||':'||updated_at::text, '|' ORDER BY id), '')
		        ||' A='||COALESCE((SELECT spot_id::text FROM vehicles WHERE id=$2), '-')
		        ||' B='||COALESCE((SELECT spot_id::text FROM vehicles WHERE id=$3), '-')
		   FROM spots WHERE hall_id=$1`, f.hall, f.vidA, f.vidB).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func batchCall(h *Handler, hall int64, body string) *httptest.ResponseRecorder {
	return callJSONRaw(h, h.BatchUpdateSpotGeometry, http.MethodPut, "/api/halls/x/spots/geometry", strconv.FormatInt(hall, 10), body)
}

// removeCall takes one spot off the plan, as the hall view does. more: what it knows of it.
func removeCall(h *Handler, hall, spot int64, more string) *httptest.ResponseRecorder {
	return batchCall(h, hall, `{"remove":[{"id":`+idStr(spot)+more+`}]}`)
}

func TestBatchArrangeAllOrNothing(t *testing.T) {
	h := testHandler(t)
	f := newBatchFixture(t, h)
	ids := func(v int64) string { return strconv.FormatInt(v, 10) }
	vTaken := planSpotVersion(t, h, f.hall, f.taken)
	vFree := planSpotVersion(t, h, f.hall, f.free)
	before := f.state(t, h)
	refused := func(what, body, code, field string, id int64) {
		t.Helper()
		got := wantConflict(t, what, batchCall(h, f.hall, body), code)
		if n, _ := got[field].(float64); int64(n) != id {
			t.Fatalf("%s: answer %v does not name %s %d", what, got, field, id)
		}
		if after := f.state(t, h); after != before {
			t.Fatalf("%s: the hall changed\nbefore %s\nafter  %s", what, before, after)
		}
	}
	place := `"place":[{"vehicle_id":` + ids(f.vidB) + `,"geometry":{"x":20,"y":1,"w":2,"h":5,"rot":0}}]`
	move := `"spots":[{"id":` + ids(f.free) + `,"geometry":{"x":14,"y":1,"w":2,"h":5,"rot":0},"expect_version":"` + vFree + `"}]`
	// A remove the pause refuses, next to a valid move and a valid place.
	refused("remove of a spot a pause returns to",
		`{"hall_rev":0,"remove":[{"id":`+ids(f.held)+`,"expect_empty":true}],`+move+`,`+place+`}`, "changed", "id", f.held)
	// A remove whose occupant is another one than the client saw.
	refused("remove naming the wrong vehicle",
		`{"remove":[{"id":`+ids(f.taken)+`,"vehicle_id":`+ids(f.vidB)+`,"expect_version":"`+vTaken+`"}],`+move+`}`, "changed", "id", f.taken)
	// A remove of a spot changed since, and one believed empty that is taken.
	refused("remove of a stale version",
		`{"remove":[{"id":`+ids(f.taken)+`,"vehicle_id":`+ids(f.vidA)+`,"expect_version":"2020-01-01T00:00:00Z"}],`+move+`}`, "changed", "id", f.taken)
	refused("remove expecting an empty spot that is taken",
		`{"remove":[{"id":`+ids(f.taken)+`,"expect_empty":true}],`+move+`}`, "changed", "id", f.taken)
	// A place of a vehicle that no longer exists.
	refused("place of a vehicle that is gone",
		`{`+move+`,"place":[{"vehicle_id":999999999,"geometry":{"x":20,"y":1,"w":2,"h":5,"rot":0}}]}`, "not_eligible", "vehicle_id", 999999999)
	// A move of a spot changed since; the remove before it is valid.
	refused("move of a stale version",
		`{"remove":[{"id":`+ids(f.taken)+`,"vehicle_id":`+ids(f.vidA)+`}],"spots":[{"id":`+ids(f.free)+`,"geometry":{"x":14,"y":1,"w":2,"h":5,"rot":0},"expect_version":"2020-01-01T00:00:00Z"}],`+place+`}`,
		"changed", "id", f.free)
	// A place onto ground the batch's own move has just covered: the overlap test
	// sees the move, and the remove and the move are not kept either.
	refused("place onto a spot the batch moved there",
		`{"remove":[{"id":`+ids(f.taken)+`,"vehicle_id":`+ids(f.vidA)+`}],"spots":[{"id":`+ids(f.free)+`,"geometry":{"x":20,"y":1,"w":2,"h":5,"rot":0},"expect_version":"`+vFree+`"}],`+place+`}`,
		"occupied", "vehicle_id", f.vidB)
	// A place of a vehicle that already stands.
	refused("place of a placed vehicle",
		`{`+move+`,"place":[{"vehicle_id":`+ids(f.vidA)+`,"geometry":{"x":20,"y":1,"w":2,"h":5,"rot":0}}]}`, "already_placed", "vehicle_id", f.vidA)
	// The whole batch against an old layout.
	if w := batchCall(h, f.hall, `{"hall_rev":3,`+move+`,`+place+`}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"layout_changed"`) {
		t.Fatalf("batch against an old layout: %d %s", w.Code, w.Body.String())
	}
	if after := f.state(t, h); after != before {
		t.Fatalf("stale batch changed the hall\nbefore %s\nafter  %s", before, after)
	}
	// A remove of a spot that is gone by now.
	refused("remove of a spot that is gone", `{"remove":[{"id":999999999}],`+move+`}`, "changed", "id", 999999999)
	for _, body := range []string{`{}`, `{"remove":[{"id":` + ids(f.free) + `}],` + move + `}`,
		`{"place":[{"vehicle_id":` + ids(f.vidB) + `},{"vehicle_id":` + ids(f.vidB) + `}]}`} {
		if c := batchCall(h, f.hall, body).Code; c != http.StatusBadRequest {
			t.Fatalf("batch %s: %d, want 400", body, c)
		}
	}
}

func TestBatchArrangeAnswer(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	f := newBatchFixture(t, h)
	ids := func(v int64) string { return strconv.FormatInt(v, 10) }
	vTaken := planSpotVersion(t, h, f.hall, f.taken)
	vFree := planSpotVersion(t, h, f.hall, f.free)
	// Take away T with A on it, move F, and place B where T stood.
	w := batchCall(h, f.hall, `{"hall_rev":0,
		"remove":[{"id":`+ids(f.taken)+`,"vehicle_id":`+ids(f.vidA)+`,"expect_version":"`+vTaken+`"}],
		"spots":[{"id":`+ids(f.free)+`,"geometry":{"x":14,"y":1,"w":2,"h":5,"rot":0},"expect_version":"`+vFree+`"}],
		"place":[{"vehicle_id":`+ids(f.vidB)+`,"geometry":{"x":1,"y":1,"w":2,"h":5,"rot":0},"label":"Neu"}]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("batch: %d %s", w.Code, w.Body.String())
	}
	var got struct {
		Updated  int               `json:"updated"`
		Removed  int               `json:"removed"`
		Versions map[string]string `json:"versions"`
		Placed   []struct {
			VehicleID int64  `json:"vehicle_id"`
			ID        int64  `json:"id"`
			Label     string `json:"label"`
			Version   string `json:"version"`
		} `json:"placed"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Updated != 1 || got.Removed != 1 || len(got.Versions) != 1 || len(got.Placed) != 1 {
		t.Fatalf("answer %s", w.Body.String())
	}
	if v := got.Versions[ids(f.free)]; v == "" || v == vFree || v != planSpotVersion(t, h, f.hall, f.free) {
		t.Fatalf("versions[%d] = %q, plan has %q (before %q)", f.free, v, planSpotVersion(t, h, f.hall, f.free), vFree)
	}
	p := got.Placed[0]
	if p.VehicleID != f.vidB || p.ID <= 0 || p.Label != "Neu" || p.Version != planSpotVersion(t, h, f.hall, p.ID) {
		t.Fatalf("placed %+v", p)
	}
	var n int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, f.taken).Scan(&n)
	var onA, onB *int64
	_ = h.Pool.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id=$1`, f.vidA).Scan(&onA)
	_ = h.Pool.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id=$1`, f.vidB).Scan(&onB)
	if n != 0 || onA != nil || onB == nil || *onB != p.ID || spotX(t, h, f.free) != 14 {
		t.Fatalf("after the batch: T kept %d, A on %v, B on %v, F at x %v", n, onA, onB, spotX(t, h, f.free))
	}
	// Each step leaves the audit entry its single operation writes.
	var audits int
	_ = h.Pool.QueryRow(ctx,
		`SELECT count(*) FROM audit_log WHERE (entity='spot' AND entity_id=$1 AND action='delete')
		    OR (entity='spot' AND entity_id=$2 AND action='create') OR (entity='hall' AND entity_id=$3 AND action='update')`,
		f.taken, p.ID, f.hall).Scan(&audits)
	if audits != 3 {
		t.Fatalf("audit entries: %d, want 3", audits)
	}
	// A batch with only a place still answers the full shape.
	_, vidC, _ := seasonFixture(t, h, "")
	w = batchCall(h, f.hall, `{"place":[{"vehicle_id":`+ids(vidC)+`,"geometry":{"x":20,"y":10,"w":2,"h":5,"rot":0}}]}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"updated":0`) || !strings.Contains(w.Body.String(), `"versions":{}`) {
		t.Fatalf("place-only batch: %d %s", w.Code, w.Body.String())
	}
}
