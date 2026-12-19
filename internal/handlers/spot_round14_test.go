package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// Spot writes carry the occupant the client saw, a footprint edit the spot
// version it saw; a layout save moves its spots in the same transaction, a link
// cuts the spot in the same transaction; generated labels stay editable.

func idStr(v int64) string { return strconv.FormatInt(v, 10) }

func TestUpdateSpotChecksOccupant(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Belegt", `{"Wm":20}`)
	taken := testSpot(t, h, hall, "T", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	free := testSpot(t, h, hall, "F", `{"x":10,"y":1,"w":2,"h":5,"rot":0}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, taken, vidA); err != nil {
		t.Fatal(err)
	}
	update := func(spot int64, label string, x int, extra string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(spot),
			`{"label":"`+label+`","geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0}`+extra+`}`)
	}
	refused := func(what string, w *httptest.ResponseRecorder, spot int64, x float64) {
		t.Helper()
		wantConflict(t, what, w, "changed")
		if got := spotX(t, h, spot); got != x {
			t.Fatalf("%s: x %v, want %v (nothing written)", what, got, x)
		}
	}
	v := planSpotVersion(t, h, hall, taken)
	refused("another vehicle than the one seen", update(taken, "T", 3, `,"expect_version":"`+v+`","vehicle_id":`+idStr(vidB)), taken, 1)
	refused("believed empty but taken", update(taken, "T", 3, `,"expect_version":"`+v+`","expect_empty":true`), taken, 1)
	// The occupant alone is a precondition too.
	refused("occupant without a version", update(taken, "T", 3, `,"vehicle_id":`+idStr(vidB)), taken, 1)
	vf := planSpotVersion(t, h, hall, free)
	refused("a vehicle on a spot that is empty", update(free, "F", 12, `,"expect_version":"`+vf+`","vehicle_id":`+idStr(vidA)), free, 10)
	// Current occupant and version: written.
	answerVersion(t, "the occupant seen", update(taken, "T", 3, `,"expect_version":"`+v+`","vehicle_id":`+idStr(vidA)))
	answerVersion(t, "empty as seen", update(free, "F", 12, `,"expect_version":"`+vf+`","expect_empty":true`))
	if spotX(t, h, taken) != 3 || spotX(t, h, free) != 12 {
		t.Fatalf("after the current writes: x %v and %v", spotX(t, h, taken), spotX(t, h, free))
	}
	// Freeing the spot gives it a new version (its footprint may have followed the
	// vehicle); a writer on the old stand is refused either way.
	v = planSpotVersion(t, h, hall, taken)
	if c := callJSONRaw(h, h.UnassignSpotVehicle, http.MethodDelete, "/api/spots/x/vehicle", idStr(taken), "").Code; c != http.StatusOK {
		t.Fatalf("unassign: %d", c)
	}
	if planSpotVersion(t, h, hall, taken) == v {
		t.Fatal("unassign kept the spot's version")
	}
	refused("the occupant left", update(taken, "T", 5, `,"expect_version":"`+v+`","expect_empty":true`), taken, 3)
}

func TestBatchMoveChecksOccupant(t *testing.T) {
	h := testHandler(t)
	f := newBatchFixture(t, h)
	vTaken := planSpotVersion(t, h, f.hall, f.taken)
	vFree := planSpotVersion(t, h, f.hall, f.free)
	before := f.state(t, h)
	moveTaken := func(occ string) string {
		return `{"hall_rev":0,"spots":[{"id":` + idStr(f.free) + `,"geometry":{"x":14,"y":1,"w":2,"h":5,"rot":0},"expect_version":"` + vFree + `","expect_empty":true},
			{"id":` + idStr(f.taken) + `,"geometry":{"x":5,"y":1,"w":2,"h":5,"rot":0},"expect_version":"` + vTaken + `"` + occ + `}]}`
	}
	for _, c := range []struct{ what, occ string }{
		{"another vehicle than the one seen", `,"vehicle_id":` + idStr(f.vidB)},
		{"believed empty but taken", `,"expect_empty":true`},
	} {
		got := wantConflict(t, c.what, batchCall(h, f.hall, moveTaken(c.occ)), "changed")
		if n, _ := got["id"].(float64); int64(n) != f.taken {
			t.Fatalf("%s: answer %v does not name spot %d", c.what, got, f.taken)
		}
		if after := f.state(t, h); after != before {
			t.Fatalf("%s: the hall changed\nbefore %s\nafter  %s", c.what, before, after)
		}
	}
	// A spot that is gone, named with an occupant: refused as changed.
	got := wantConflict(t, "gone", batchCall(h, f.hall, `{"spots":[{"id":999999999,"geometry":{},"expect_empty":true}]}`), "changed")
	if n, _ := got["id"].(float64); int64(n) != 999999999 {
		t.Fatalf("gone spot: answer %v", got)
	}
	if w := batchCall(h, f.hall, moveTaken(`,"vehicle_id":`+idStr(f.vidA))); w.Code != http.StatusOK {
		t.Fatalf("the occupants seen: %d %s", w.Code, w.Body.String())
	}
	if spotX(t, h, f.taken) != 5 || spotX(t, h, f.free) != 14 {
		t.Fatalf("after the batch: x %v and %v", spotX(t, h, f.taken), spotX(t, h, f.free))
	}
}

func TestCutLabelAndSpotLabelFor(t *testing.T) {
	if got := cutLabel("abc", 5); got != "abc" {
		t.Fatalf("short: %q", got)
	}
	// "ä" is two bytes: a cut in its middle backs off to before it.
	if got := cutLabel("aää", 4); got != "aä" {
		t.Fatalf("multibyte: %q", got)
	}
	if got := cutLabel("ab cd", 3); got != "ab" {
		t.Fatalf("trailing blank: %q", got)
	}
	long := strings.Repeat("ä", 70)
	l := spotLabelFor(long, 123456)
	if len(l) > maxNameLen || !utf8.ValidString(l) || !strings.HasSuffix(l, " #123456") {
		t.Fatalf("label of 70 umlauts: %q (%d bytes)", l, len(l))
	}
	if got := spotLabelFor("Eriba", 7); got != "Eriba #7" {
		t.Fatalf("short label: %q", got)
	}
}

func TestFreeSpotLabelStaysWithinLimit(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Etiketten", `{"Wm":200}`)
	ascii := strings.Repeat("x", maxNameLen)
	umlauts := strings.Repeat("ä", maxNameLen/2)
	testSpot(t, h, hall, ascii, `{"x":190,"y":1,"w":1,"h":1}`)
	testSpot(t, h, hall, umlauts, `{"x":190,"y":10,"w":1,"h":1}`)
	// The first candidate with a counter is taken as well: the next one is used.
	testSpot(t, h, hall, cutLabel(umlauts, maxNameLen-4)+" (2)", `{"x":190,"y":20,"w":1,"h":1}`)
	place := func(label string, x int) (int64, string) {
		t.Helper()
		_, vid, _ := seasonFixture(t, h, "")
		w := batchCall(h, hall, `{"place":[{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0},"label":"`+label+`"}]}`)
		var got struct {
			Placed []placedVehicle `json:"placed"`
		}
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Placed) != 1 {
			t.Fatalf("place with label %q: %d %s", label, w.Code, w.Body.String())
		}
		return got.Placed[0].ID, got.Placed[0].Label
	}
	// An unused valid base stays as it is.
	if _, l := place("Frei", 1); l != "Frei" {
		t.Fatalf("unused base: %q", l)
	}
	cases := []struct{ base, want string }{
		{ascii, strings.Repeat("x", maxNameLen-4) + " (2)"},
		{umlauts, cutLabel(umlauts, maxNameLen-4) + " (3)"},
	}
	for i, c := range cases {
		id, l := place(c.base, 10+10*i)
		if l != c.want || len(l) > maxNameLen || !utf8.ValidString(l) {
			t.Fatalf("label for a taken base of %d bytes: %q (%d bytes), want %q", len(c.base), l, len(l), c.want)
		}
		// The generated label is one a spot edit accepts.
		w := callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(id),
			`{"label":"`+l+`","geometry":{"x":`+strconv.Itoa(30+10*i)+`,"y":1,"w":2,"h":5,"rot":0}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("edit of the spot labeled %q: %d %s", l, w.Code, w.Body.String())
		}
	}
}

// dimsSpot: a vehicle standing on a spot with geometry of its own.
func dimsSpot(t *testing.T, h *Handler) (hall, spot, vid int64) {
	t.Helper()
	garage, _ := testGarage(t, h)
	hall = testHall(t, h, garage, "Maße", `{"Wm":20}`)
	spot = testSpot(t, h, hall, "M1", `{"x":1,"y":1}`)
	_, vid, _ = seasonFixture(t, h, "")
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=$1, length_m=5, width_m=2 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	return hall, spot, vid
}

func vehicleLength(t *testing.T, h *Handler, vid int64) float64 {
	t.Helper()
	var l float64
	if err := h.Pool.QueryRow(context.Background(), `SELECT COALESCE(length_m, 0) FROM vehicles WHERE id=$1`, vid).Scan(&l); err != nil {
		t.Fatal(err)
	}
	return l
}

func TestSetVehicleDimensionsExpectSpotVersion(t *testing.T) {
	h := testHandler(t)
	hall, spot, vid := dimsSpot(t, h)
	dims := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid), body)
	}
	seen := planSpotVersion(t, h, hall, spot)
	// Someone else moves the spot: an edit based on the old version is refused.
	if c := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", idStr(spot), `{"geometry":{"x":3,"y":1}}`).Code; c != http.StatusOK {
		t.Fatalf("foreign move: %d", c)
	}
	wantConflict(t, "footprint edit of a stale spot", dims(`{"length_m":6,"width_m":2,"expect_spot_version":"`+seen+`"}`), "changed")
	wantConflict(t, "height edit of a stale spot", dims(`{"length_m":5,"width_m":2,"height_m":3,"expect_spot_version":"`+seen+`"}`), "changed")
	if l := vehicleLength(t, h, vid); l != 5 {
		t.Fatalf("refused edit wrote length %v", l)
	}
	// Current: written, and the answer names the spot's new version.
	seen = planSpotVersion(t, h, hall, spot)
	w := dims(`{"length_m":6,"width_m":2,"expect_spot_version":"` + seen + `"}`)
	var got struct {
		SpotVersion string `json:"spot_version"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.SpotVersion == "" || got.SpotVersion == seen ||
		got.SpotVersion != planSpotVersion(t, h, hall, spot) || vehicleLength(t, h, vid) != 6 {
		t.Fatalf("current footprint edit: %d %s (before %s, plan %s)", w.Code, w.Body.String(), seen, planSpotVersion(t, h, hall, spot))
	}
	// A height-only edit on the current version leaves the spot version alone.
	seen = got.SpotVersion
	if w := dims(`{"length_m":6,"width_m":2,"height_m":3,"expect_spot_version":"` + seen + `"}`); w.Code != http.StatusOK || strings.Contains(w.Body.String(), "spot_version") {
		t.Fatalf("height edit: %d %s", w.Code, w.Body.String())
	}
	if planSpotVersion(t, h, hall, spot) != seen {
		t.Fatal("a height edit advanced the spot version")
	}
	// A vehicle that stands nowhere has no spot to compare.
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if c := dims(`{"length_m":7,"width_m":2,"expect_spot_version":"2020-01-01T00:00:00Z"}`).Code; c != http.StatusOK {
		t.Fatalf("unplaced vehicle with a version: %d", c)
	}
}

// The spot is deleted between the edit's unlocked read and its lock: the foreign
// key frees the vehicle, and the edit starts over instead of answering 404.
func TestSetVehicleDimensionsRetriesVanishedSpot(t *testing.T) {
	h := testHandler(t)
	_, spot, vid := dimsSpot(t, h)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	del := holdSpotForAssignment(t, h, ctx, spot)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest(http.MethodPut, "/api/vehicles/x/dimensions", strings.NewReader(`{"length_m":6,"width_m":2}`)).WithContext(ctx)
		r.SetPathValue("id", idStr(vid))
		w := httptest.NewRecorder()
		h.SetVehicleDimensions(w, r)
		done <- w
	}()
	waitForLockWaiter(t, h, ctx)
	if _, err := del.Exec(ctx, `DELETE FROM spots WHERE id=$1`, spot); err != nil {
		t.Fatal(err)
	}
	if err := del.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case w := <-done:
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "spot_version") {
			t.Fatalf("edit after the spot vanished: %d %s, want 200 without spot_version", w.Code, w.Body.String())
		}
	case <-ctx.Done():
		t.Fatal("the edit did not finish")
	}
	if l := vehicleLength(t, h, vid); l != 6 {
		t.Fatalf("length %v, want 6", l)
	}
}

func TestLayoutSaveWithSpots(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	f := newBatchFixture(t, h)
	hall := idStr(f.hall)
	geometry := func() string {
		var g string
		if err := h.Pool.QueryRow(ctx, `SELECT geometry::text FROM halls WHERE id=$1`, f.hall).Scan(&g); err != nil {
			t.Fatal(err)
		}
		return g
	}
	save := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", hall, body)
	}
	vTaken := planSpotVersion(t, h, f.hall, f.taken)
	vFree := planSpotVersion(t, h, f.hall, f.free)
	before, beforeGeom := f.state(t, h), geometry()
	shifted := func(occTaken, versionFree string) string {
		return `{"name":"Anordnen","geometry":{"Wm":41},"rev":0,"spots":[
			{"id":` + idStr(f.taken) + `,"geometry":{"x":2,"y":1,"w":2,"h":5,"rot":0},"expect_version":"` + vTaken + `"` + occTaken + `},
			{"id":` + idStr(f.free) + `,"geometry":{"x":11,"y":1,"w":2,"h":5,"rot":0},"expect_version":"` + versionFree + `","expect_empty":true}]}`
	}
	unchanged := func(what string) {
		t.Helper()
		if after := f.state(t, h); after != before || geometry() != beforeGeom || hallRev(t, h, f.hall) != 0 {
			t.Fatalf("%s: something was saved (rev %d)\nbefore %s %s\nafter  %s %s", what, hallRev(t, h, f.hall), before, beforeGeom, after, geometry())
		}
	}
	got := wantConflict(t, "a spot moved since", save(shifted(`,"vehicle_id":`+idStr(f.vidA), "2020-01-01T00:00:00Z")), "changed")
	if n, _ := got["id"].(float64); int64(n) != f.free {
		t.Fatalf("answer %v does not name spot %d", got, f.free)
	}
	unchanged("stale spot version")
	wantConflict(t, "another occupant", save(shifted(`,"vehicle_id":`+idStr(f.vidB), vFree)), "changed")
	unchanged("wrong occupant")
	// A stale layout answers as a layout save always did: rev, no code.
	w := save(strings.Replace(shifted(`,"vehicle_id":`+idStr(f.vidA), vFree), `"rev":0`, `"rev":5`, 1))
	if w.Code != http.StatusConflict || strings.Contains(w.Body.String(), `"code"`) || !strings.Contains(w.Body.String(), `"rev":0`) {
		t.Fatalf("stale layout: %d %s", w.Code, w.Body.String())
	}
	unchanged("stale layout")
	if c := save(strings.Replace(shifted(`,"vehicle_id":`+idStr(f.vidA), vFree), `"rev":0,`, ``, 1)).Code; c != http.StatusBadRequest {
		t.Fatalf("spots without rev: %d, want 400", c)
	}
	unchanged("spots without rev")
	// Everything as seen: layout and spots saved together.
	w = save(shifted(`,"vehicle_id":`+idStr(f.vidA), vFree))
	var ok struct {
		Rev      int               `json:"rev"`
		Versions map[string]string `json:"versions"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &ok) != nil || ok.Rev != 1 || len(ok.Versions) != 2 {
		t.Fatalf("layout save with spots: %d %s", w.Code, w.Body.String())
	}
	for _, s := range []int64{f.taken, f.free} {
		if v := ok.Versions[idStr(s)]; v == "" || v != planSpotVersion(t, h, f.hall, s) {
			t.Fatalf("versions[%d] = %q, plan has %q", s, v, planSpotVersion(t, h, f.hall, s))
		}
	}
	if spotX(t, h, f.taken) != 2 || spotX(t, h, f.free) != 11 || !strings.Contains(geometry(), `"Wm": 41`) {
		t.Fatalf("after the save: x %v and %v, geometry %s", spotX(t, h, f.taken), spotX(t, h, f.free), geometry())
	}
	// Without spots the save is as before.
	if w := save(`{"name":"Anordnen","geometry":{"Wm":42},"rev":1}`); w.Code != http.StatusOK || strings.Contains(w.Body.String(), "versions") {
		t.Fatalf("plain layout save: %d %s", w.Code, w.Body.String())
	}
}

func TestAssignSpotVehicleWithGeometry(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Zuschnitt", `{"Wm":20}`)
	spot := testSpot(t, h, hall, "Z1", `{"x":1,"y":1,"w":3,"h":6,"rot":0}`)
	testSpot(t, h, hall, "Z2", `{"x":10,"y":1,"w":3,"h":6,"rot":0}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	link := func(vid int64, extra string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", idStr(spot),
			`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":2,"y":1,"w":2,"h":5,"rot":0,"status":"busy"}`+extra+`}`)
	}
	state := func() string {
		var s string
		if err := h.Pool.QueryRow(ctx,
			`SELECT label||':'||geometry::text||':'||COALESCE((SELECT id::text FROM vehicles WHERE spot_id=$1), '-') FROM spots WHERE id=$1`, spot).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	seen := planSpotVersion(t, h, hall, spot)
	before := state()
	wantConflict(t, "cut and link of a stale spot", link(vidA, `,"label":"Neu","hall_rev":0,"expect_version":"2020-01-01T00:00:00Z","expect_empty":true`), "changed")
	if state() != before {
		t.Fatalf("refused link wrote %s", state())
	}
	if w := link(vidA, `,"label":"Z2","hall_rev":0,"expect_version":"`+seen+`","expect_empty":true`); w.Code != http.StatusConflict {
		t.Fatalf("label of another spot: %d %s", w.Code, w.Body.String())
	}
	if state() != before {
		t.Fatalf("link with a taken label wrote %s", state())
	}
	if c := link(vidA, `,"label":"   "`).Code; c != http.StatusBadRequest {
		t.Fatalf("blank label: %d, want 400", c)
	}
	v := answerVersion(t, "cut and link", link(vidA, `,"label":"Neu","hall_rev":0,"expect_version":"`+seen+`","expect_empty":true`))
	if s := state(); !strings.HasPrefix(s, "Neu:") || !strings.Contains(s, `"w": 2`) || !strings.HasSuffix(s, ":"+idStr(vidA)) {
		t.Fatalf("after cut and link: %s", s)
	}
	if v != planSpotVersion(t, h, hall, spot) {
		t.Fatalf("link answered %s, plan has %s", v, planSpotVersion(t, h, hall, spot))
	}
	// A link that fails at the vehicle (spot taken, no precondition) keeps the cut out too.
	before = state()
	if w := callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", idStr(spot),
		`{"vehicle_id":`+idStr(vidB)+`,"geometry":{"x":5,"y":1,"w":2,"h":5,"rot":0}}`); w.Code != http.StatusConflict {
		t.Fatalf("link onto a taken spot: %d %s", w.Code, w.Body.String())
	}
	if state() != before {
		t.Fatalf("failed link kept its cut: %s", state())
	}
	// Without geometry and label as before: the spot keeps its geometry.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vidA); err != nil {
		t.Fatal(err)
	}
	if w := callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", idStr(spot), `{"vehicle_id":`+idStr(vidB)+`}`); w.Code != http.StatusOK {
		t.Fatalf("plain link: %d %s", w.Code, w.Body.String())
	}
	if s := state(); !strings.Contains(s, `"w": 2`) || !strings.HasSuffix(s, ":"+idStr(vidB)) {
		t.Fatalf("after the plain link: %s", s)
	}
}
