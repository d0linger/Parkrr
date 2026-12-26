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
)

// storedSpotSize reads a spot's stored geometry width and length ("w", "h").
func storedSpotSize(t *testing.T, h *Handler, spot int64) (w, l float64) {
	t.Helper()
	if err := h.Pool.QueryRow(context.Background(),
		`SELECT COALESCE((geometry->>'w')::numeric, 0), COALESCE((geometry->>'h')::numeric, 0) FROM spots WHERE id=$1`, spot).Scan(&w, &l); err != nil {
		t.Fatal(err)
	}
	return w, l
}

func hallRevOf(t *testing.T, h *Handler, hall int64) int {
	t.Helper()
	var rev int
	if err := h.Pool.QueryRow(context.Background(), `SELECT rev FROM halls WHERE id=$1`, hall).Scan(&rev); err != nil {
		t.Fatal(err)
	}
	return rev
}

// The dimensions and the spot's new footprint are one write: both are stored or
// neither, under the spot's version and the layout revision the client named.
func TestSetVehicleDimensionsWritesFootprintTogether(t *testing.T) {
	h := testHandler(t)
	hall, spot, vid := dimsSpot(t, h)
	dims := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid), body)
	}
	rev := strconv.Itoa(hallRevOf(t, h, hall))
	foot := `"spot_geometry":{"x":0.5,"y":1,"w":6,"h":2.5,"rot":0}`

	// Without the spot's version the footprint is not taken.
	if c := dims(`{"length_m":6,"width_m":2.5,` + foot + `}`).Code; c != http.StatusBadRequest {
		t.Fatalf("footprint without expect_spot_version: %d", c)
	}
	// A stale layout revision refuses both writes.
	seen := planSpotVersion(t, h, hall, spot)
	wantConflict(t, "stale layout", dims(`{"length_m":6,"width_m":2.5,"expect_spot_version":"`+seen+`","hall_rev":`+strconv.Itoa(hallRevOf(t, h, hall)+1)+`,`+foot+`}`), "layout_changed")
	if l := vehicleLength(t, h, vid); l != 5 {
		t.Fatalf("refused write stored length %v", l)
	}
	if w, _ := storedSpotSize(t, h, spot); w != 0 {
		t.Fatalf("refused write stored footprint w=%v", w)
	}
	// Current: both stored, the answer names the spot's new version.
	w := dims(`{"length_m":6,"width_m":2.5,"expect_spot_version":"` + seen + `","hall_rev":` + rev + `,` + foot + `}`)
	var got struct {
		SpotVersion string `json:"spot_version"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.SpotVersion != planSpotVersion(t, h, hall, spot) {
		t.Fatalf("combined write: %d %s", w.Code, w.Body.String())
	}
	if l := vehicleLength(t, h, vid); l != 6 {
		t.Fatalf("length %v", l)
	}
	if fw, fl := storedSpotSize(t, h, spot); fw != 6 || fl != 2.5 {
		t.Fatalf("footprint %v×%v", fw, fl)
	}
	// Repeating the same values with the footprint again (a lost answer, say) is
	// harmless: it stores the same and moves the version on.
	if w := dims(`{"length_m":6,"width_m":2.5,"expect_spot_version":"` + got.SpotVersion + `","hall_rev":` + rev + `,` + foot + `}`); w.Code != http.StatusOK {
		t.Fatalf("repeat: %d %s", w.Code, w.Body.String())
	}
	// The footprint someone else set since is not overwritten by an edit based on
	// the old version, and the dimensions are not stored either.
	before := planSpotVersion(t, h, hall, spot)
	if c := callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(spot), `{"label":"M1","geometry":{"x":0.5,"y":1,"w":7,"h":3}}`).Code; c != http.StatusOK {
		t.Fatalf("foreign footprint: %d", c)
	}
	wantConflict(t, "footprint over another's", dims(`{"length_m":5.5,"width_m":2.5,"expect_spot_version":"`+before+`","hall_rev":`+rev+`,`+foot+`}`), "changed")
	if fw, _ := storedSpotSize(t, h, spot); fw != 7 {
		t.Fatalf("foreign footprint overwritten: w=%v", fw)
	}
	if l := vehicleLength(t, h, vid); l != 6 {
		t.Fatalf("refused write stored length %v", l)
	}
	// A footprint that reaches into another spot is refused like a placement, and
	// the dimensions are not stored either.
	testSpot(t, h, hall, "M2", `{"x":8,"y":1,"w":5,"h":2.5,"rot":0}`)
	seen = planSpotVersion(t, h, hall, spot)
	wantConflict(t, "footprint into another spot", dims(`{"length_m":9,"width_m":2.5,"expect_spot_version":"`+seen+`","hall_rev":`+rev+`,"spot_geometry":{"x":0.5,"y":1,"w":9,"h":2.5,"rot":0}}`), "occupied")
	if l := vehicleLength(t, h, vid); l != 6 {
		t.Fatalf("refused overlap stored length %v", l)
	}
	if fw, _ := storedSpotSize(t, h, spot); fw != 7 {
		t.Fatalf("refused overlap stored footprint w=%v", fw)
	}
	before = seen
	// A vehicle that stands nowhere has no footprint to write.
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	wantConflict(t, "no spot", dims(`{"length_m":5,"width_m":2,"expect_spot_version":"`+before+`",`+foot+`}`), "changed")
}

// Undo of a removal names the spot the vehicle was taken from. Once someone else
// placed and removed the vehicle again, that removal governs: the old Undo is
// refused instead of restoring the superseded position.
func TestPlacementUndoBoundToItsRemoval(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := strconv.FormatInt(testHall(t, h, garage, "Undo", `{}`), 10)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(x int, undo string) *httptest.ResponseRecorder {
		body := `{"vehicle_id":` + idStr(vid) + `,"geometry":{"x":` + strconv.Itoa(x) + `,"y":1,"w":5,"h":2,"rot":0}`
		if undo != "" {
			body += `,"undo_of_spot":` + undo
		}
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall, body+`}`)
	}
	placed := func(w *httptest.ResponseRecorder) string {
		t.Helper()
		var got struct {
			ID int64 `json:"id"`
		}
		if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("place: %d %s", w.Code, w.Body.String())
		}
		return idStr(got.ID)
	}
	remove := func(spot string) {
		t.Helper()
		if c := callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/api/spots/x", spot, "").Code; c != http.StatusOK && c != http.StatusNoContent {
			t.Fatalf("remove %s: %d", spot, c)
		}
	}
	first := placed(place(1, ""))
	remove(first)
	// Someone else places the vehicle and removes it again.
	second := placed(place(10, ""))
	remove(second)
	// The first Undo is refused; the vehicle stays unplaced.
	wantConflict(t, "superseded undo", place(1, first), "changed")
	// The Undo of the latest removal goes through.
	placed(place(10, second))
	// A vehicle that never stood anywhere has no removal to undo.
	_, fresh, _ := seasonFixture(t, h, "")
	w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall,
		`{"vehicle_id":`+idStr(fresh)+`,"geometry":{"x":20,"y":1,"w":5,"h":2,"rot":0},"undo_of_spot":`+first+`}`)
	wantConflict(t, "undo without a removal", w, "changed")
}

// A placement answers with the spot the vehicle had left last before. A client that takes it
// back names, for the removal before it, the spot of that placement: the vehicle left it last.
func TestPlacementNamesTheSpotLeftBefore(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := strconv.FormatInt(testHall(t, h, garage, "Left", `{}`), 10)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(x int, undo string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall,
			`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":5,"h":2,"rot":0}`+undo+`}`)
	}
	// Places the vehicle, checks what it had left last and takes it off again.
	placedAndRemoved := func(what string, w *httptest.ResponseRecorder, before *int64) int64 {
		t.Helper()
		var got struct {
			ID       int64  `json:"id"`
			LeftSpot *int64 `json:"left_spot"`
		}
		if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &got) != nil || !strings.Contains(w.Body.String(), `"left_spot"`) {
			t.Fatalf("%s: %d %s", what, w.Code, w.Body.String())
		}
		if (before == nil) != (got.LeftSpot == nil) || (before != nil && *got.LeftSpot != *before) {
			t.Fatalf("%s: left_spot is not the one left before: %s", what, w.Body.String())
		}
		if c := callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/api/spots/x", idStr(got.ID), "").Code; c != http.StatusOK && c != http.StatusNoContent {
			t.Fatalf("%s: remove: %d", what, c)
		}
		return got.ID
	}
	first := placedAndRemoved("never placed before", place(1, ""), nil)
	second := placedAndRemoved("placed again elsewhere", place(10, ""), &first)
	// Both taken back: the removal of the first spot, by the name of the second one.
	wantConflict(t, "by the name of the first spot", place(1, `,"undo_of_spot":`+idStr(first)), "changed")
	placedAndRemoved("by the name of the second spot", place(1, `,"undo_of_spot":`+idStr(second)), &second)
}

// A batch move is checked where it ends up: an arrangement computed from an older
// plan must not cover a spot placed since. Spots that trade places within the
// batch are checked in their final positions and pass.
func TestBatchMoveCheckedForOverlap(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Batch", `{}`)
	id := strconv.FormatInt(hall, 10)
	a := idStr(testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`))
	b := idStr(testSpot(t, h, hall, "B", `{"x":10,"y":1,"w":5,"h":2,"rot":0}`))
	batch := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.BatchUpdateSpotGeometry, http.MethodPut, "/api/halls/x/spots/geometry", id, body)
	}
	// A onto B (placed after the client loaded its plan): refused, nothing moved.
	w := wantConflict(t, "move onto another spot", batch(`{"spots":[{"id":`+a+`,"geometry":{"x":10.5,"y":1,"w":5,"h":2,"rot":0}}]}`), "occupied")
	if got, _ := w["id"].(float64); idStr(int64(got)) != a {
		t.Fatalf("conflict names %v, want spot %s", w["id"], a)
	}
	if fw, _ := storedSpotSize(t, h, mustID(t, a)); fw != 5 {
		t.Fatalf("spot A changed: w=%v", fw)
	}
	// A and B trade places in one batch: fine.
	if w := batch(`{"spots":[{"id":` + a + `,"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}},{"id":` + b + `,"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0}}]}`); w.Code != http.StatusOK {
		t.Fatalf("swap: %d %s", w.Code, w.Body.String())
	}
}

func mustID(t *testing.T, s string) int64 {
	t.Helper()
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// Sizes the footprint leaves out come from the category's defaults, as the plan
// draws the spot: a short default length does not reach the neighbor.
func TestSetVehicleDimensionsFootprintUsesCategoryDefaults(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	hall, spot, vid := dimsSpot(t, h)
	var cat int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO categories (name, default_length_m, default_width_m) VALUES ('Kurz-'||clock_timestamp()::text, 2, 2) RETURNING id`).Scan(&cat); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET category_id=$1 WHERE id=$2`, cat, vid); err != nil {
		t.Fatal(err)
	}
	testSpot(t, h, hall, "N", `{"x":4,"y":1,"w":3,"h":2,"rot":0}`)
	seen := planSpotVersion(t, h, hall, spot)
	w := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid),
		`{"length_m":null,"width_m":2,"expect_spot_version":"`+seen+`","spot_geometry":{"x":1,"y":1,"h":2,"rot":0}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("footprint from the category default: %d %s", w.Code, w.Body.String())
	}
}

// The answer names the sizes that count from here on, the category's for one left empty. With
// them the next write passes expect_dims, without the plan being loaded in between.
func TestSetVehicleDimensionsAnswersWhatCounts(t *testing.T) {
	h := testHandler(t)
	_, _, vid := dimsSpot(t, h)
	var cat int64
	if err := h.Pool.QueryRow(t.Context(), `INSERT INTO categories (name, default_length_m, default_width_m, default_height_m, default_weight_t) VALUES ('Vorgabe-'||clock_timestamp()::text, 6, 2.2, 2.8, 1.5) RETURNING id`).Scan(&cat); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET category_id=$1, spot_id=NULL WHERE id=$2`, cat, vid); err != nil {
		t.Fatal(err)
	}
	put := func(body string) string {
		t.Helper()
		w := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid), body)
		var res struct {
			Dims json.RawMessage `json:"dims"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", body, w.Code, w.Body.String())
		}
		return string(res.Dims)
	}
	dims := put(`{"length_m":5.5,"width_m":null,"height_m":null,"weight_t":2}`)
	if want := `{"length_m":5.5,"width_m":2.2,"height_m":2.8,"weight_t":2}`; dims != want {
		t.Errorf("answered %s, want %s", dims, want)
	}
	put(`{"length_m":5.6,"width_m":2.2,"height_m":2.8,"weight_t":2,"expect_dims":` + dims + `}`)
}

// "Maße" while a vehicle is being placed: the client saw it stand nowhere. On a spot by now,
// nothing is written; the footprint there was worked out for the size it had.
func TestSetVehicleDimensionsExpectUnplaced(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	hall, spot, vid := dimsSpot(t, h) // 5 × 2, on the spot
	const body = `{"length_m":8,"width_m":2,"expect_unplaced":true,"expect_dims":{"length_m":5,"width_m":2}}`
	put := func() *httptest.ResponseRecorder {
		return callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid), body)
	}
	seen := planSpotVersion(t, h, hall, spot)
	unchanged := func(what string) {
		t.Helper()
		if l := vehicleLength(t, h, vid); l != 5 {
			t.Errorf("%s: length %v written", what, l)
		}
		if v := planSpotVersion(t, h, hall, spot); v != seen {
			t.Errorf("%s: the spot's version moved from %s to %s", what, seen, v)
		}
	}
	wantConflict(t, "placed before the request", put(), "already_placed")
	unchanged("placed before the request")

	// Placed between the request's first look at the vehicle and its lock.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	other, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Rollback(context.Background()) })
	if _, err := other.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- put() }()
	waitForLockWaiter(t, h, ctx)
	if err := other.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case w := <-done:
		wantConflict(t, "placed while the request ran", w, "already_placed")
	case <-ctx.Done():
		t.Fatal("the edit did not finish")
	}
	unchanged("placed while the request ran")

	// Standing nowhere, it is measured.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if w := put(); w.Code != http.StatusOK || vehicleLength(t, h, vid) != 8 {
		t.Fatalf("unplaced: %d %s, length %v", w.Code, w.Body.String(), vehicleLength(t, h, vid))
	}
}

// A dimensions-only write never moves a plan footprint: a spot without a size of
// its own keeps the size it was drawn with, stored now, instead of following the
// vehicle's new length into its neighbor unchecked.
func TestSetVehicleDimensionsAloneKeepsFootprint(t *testing.T) {
	h := testHandler(t)
	_, spot, vid := dimsSpot(t, h) // spot {x:1,y:1} without size, vehicle 5 × 2
	w := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", idStr(vid), `{"length_m":8,"width_m":2}`)
	if w.Code != http.StatusOK {
		t.Fatalf("dimensions: %d %s", w.Code, w.Body.String())
	}
	if fw, fl := storedSpotSize(t, h, spot); fw != 5 || fl != 2 {
		t.Fatalf("footprint after a dimensions-only write: %v×%v, want 5×2", fw, fl)
	}
	if l := vehicleLength(t, h, vid); l != 8 {
		t.Fatalf("length %v", l)
	}
}

// Apply compares the footprint the editor's review drew, not only the version:
// a vehicle collected from a spot without a size of its own changes that spot's
// footprint without writing the spot.
func TestApplyHallDraftComparesFootprints(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	hall, spot, vid := dimsSpot(t, h)
	id := strconv.FormatInt(hall, 10)
	w := callJSONRaw(h, h.SaveHallDraft, http.MethodPut, "/api/halls/x/draft", id, `{"geometry":{"Wm":20},"base_rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft: %d %s", w.Code, w.Body.String())
	}
	at := savedAt(t, w)
	seen := `[{"id":` + idStr(spot) + `,"version":"` + planSpotVersion(t, h, hall, spot) + `","x":1,"y":1,"w":5,"h":2,"rot":0}]`
	apply := func() *httptest.ResponseRecorder {
		return callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id,
			`{"geometry":{"Wm":20},"rev":0,"seen_at":"`+at+`","spots_seen":`+seen+`}`)
	}
	// Collected (the status path clears the assignment, not the spot).
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if w := apply(); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"spots_changed"`) {
		t.Fatalf("apply after the footprint changed: %d %s, want 409 spots_changed", w.Code, w.Body.String())
	}
	// Back as the review drew it: the same version, the same footprint.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	if w := apply(); w.Code != http.StatusOK {
		t.Fatalf("apply with the footprint as seen: %d %s", w.Code, w.Body.String())
	}
}

// The layout save checks the spots it moves explicitly where they end up: a
// vehicle placed after the editor loaded the plan is not covered.
func TestLayoutSaveMoveCheckedForOverlap(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Layout", `{"Wm":30}`)
	id := strconv.FormatInt(hall, 10)
	a := idStr(testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`))
	testSpot(t, h, hall, "B", `{"x":10,"y":1,"w":5,"h":2,"rot":0}`) // placed after the editor loaded
	w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id,
		`{"name":"Layout","geometry":{"Wm":30},"rev":`+strconv.Itoa(hallRevOf(t, h, hall))+`,"spots":[{"id":`+a+`,"geometry":{"x":11,"y":1,"w":5,"h":2,"rot":0}}]}`)
	wantConflict(t, "layout save over a new placement", w, "occupied")
	if fw, _ := storedSpotSize(t, h, mustID(t, a)); fw != 5 {
		t.Fatalf("spot A changed: w=%v", fw)
	}
	w = callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id,
		`{"name":"Layout","geometry":{"Wm":30},"rev":`+strconv.Itoa(hallRevOf(t, h, hall))+`,"spots":[{"id":`+a+`,"geometry":{"x":2,"y":1,"w":5,"h":2,"rot":0}}]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("layout save to a free position: %d %s", w.Code, w.Body.String())
	}
}

// A spot edit with preconditions and a link of a vehicle are checked for
// overlap when they change the footprint; an edit that leaves it as it is (a
// status change of a spot that already overlaps) is not refused.
func TestSpotEditAndLinkCheckedForOverlap(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Kante", `{"Wm":30}`)
	a := testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	testSpot(t, h, hall, "B", `{"x":10,"y":1,"w":5,"h":2,"rot":0}`)
	edit := func(geom string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(a),
			`{"label":"A","geometry":`+geom+`,"expect_version":"`+planSpotVersion(t, h, hall, a)+`","expect_empty":true}`)
	}
	wantConflict(t, "edit into B", edit(`{"x":9,"y":1,"w":5,"h":2,"rot":0}`), "occupied")
	if fw, _ := storedSpotSize(t, h, a); fw != 5 {
		t.Fatalf("refused edit stored w=%v", fw)
	}
	// A spot that already overlaps (stored by an older client) keeps taking status edits.
	if _, err := h.Pool.Exec(context.Background(), `UPDATE spots SET geometry='{"x":9,"y":1,"w":5,"h":2,"rot":0}' WHERE id=$1`, a); err != nil {
		t.Fatal(err)
	}
	if w := edit(`{"x":9,"y":1,"w":5,"h":2,"rot":0,"status":"resv"}`); w.Code != http.StatusOK {
		t.Fatalf("status edit of an overlapping spot: %d %s", w.Code, w.Body.String())
	}
	// Linking a vehicle with a geometry into B is refused.
	c := testSpot(t, h, hall, "C", `{"x":1,"y":6,"w":5,"h":2,"rot":0}`)
	_, vid, _ := seasonFixture(t, h, "")
	w := callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", idStr(c),
		`{"vehicle_id":`+idStr(vid)+`,"expect_version":"`+planSpotVersion(t, h, hall, c)+`","expect_empty":true,"geometry":{"x":10,"y":1.5,"w":5,"h":2,"rot":0}}`)
	wantConflict(t, "link into B", w, "occupied")
	var on *int64
	if err := h.Pool.QueryRow(context.Background(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&on); err != nil || on != nil {
		t.Fatalf("refused link assigned the vehicle: %v %v", on, err)
	}
}

// A coordinate stored as a string that spells a number is read as that number,
// as the planners draw it: the overlap check does not put it at the default.
func TestJsNumReadsNumericText(t *testing.T) {
	for raw, want := range map[string]float64{`10`: 10, `"10"`: 10, `" 2.5 "`: 2.5, `"+.5"`: 0.5, `"1e1"`: 10, `null`: 0, `"x"`: -1, `"0x10"`: -1, `"\ufeff10"`: -1, `"\u008510"`: -1, `"\t10"`: -1, `""`: -1, `[1]`: -1, ``: -1} {
		if got := jsNum([]byte(raw), -1); got != want {
			t.Errorf("jsNum(%s) = %v, want %v", raw, got, want)
		}
	}
}

func TestSpotEditSeesNumericTextNeighbor(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Text", `{"Wm":30}`)
	a := testSpot(t, h, hall, "A", `{"x":20,"y":1,"w":2,"h":2,"rot":0}`)
	testSpot(t, h, hall, "B", `{"x":"10","y":1,"w":2,"h":2,"rot":0}`)
	edit := func(x string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(a),
			`{"label":"A","geometry":{"x":`+x+`,"y":1,"w":2,"h":2,"rot":0},"expect_version":"`+planSpotVersion(t, h, hall, a)+`","expect_empty":true}`)
	}
	// x=1 is free (B stands at 10, not at the default 1).
	if w := edit("1"); w.Code != http.StatusOK {
		t.Fatalf("move to a free position: %d %s", w.Code, w.Body.String())
	}
	wantConflict(t, "move onto B at \"10\"", edit("10.5"), "occupied")
}
