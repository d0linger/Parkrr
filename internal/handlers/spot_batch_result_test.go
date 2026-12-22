package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A named batch is carried out once. Repeated, it is answered with the first result, and
// the result can be asked for: a client whose answer got lost still has its way back.
func TestNamedSpotBatchResult(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 2)
	op := strings.Repeat("0a", 16)
	ask := func(hall int64, op string) (int, bool, map[string]time.Time) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/halls/x/spots/batches/x", nil)
		req.SetPathValue("id", strconv.FormatInt(hall, 10))
		req.SetPathValue("op", op)
		rec := httptest.NewRecorder()
		h.SpotBatchResult(rec, req)
		var got struct {
			Done     bool                 `json:"done"`
			Versions map[string]time.Time `json:"versions"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		return rec.Code, got.Done, got.Versions
	}
	if code, done, _ := ask(hallID, op); code != http.StatusOK || done {
		t.Fatalf("before: %d %v", code, done)
	}
	body := map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 5, "y": 5, "w": 2, "h": 2}}}}
	versions := func(rec *httptest.ResponseRecorder) map[string]time.Time {
		t.Helper()
		var got struct {
			Versions map[string]time.Time `json:"versions"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || len(got.Versions) != 1 {
			t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
		}
		return got.Versions
	}
	key := strconv.FormatInt(ids[0], 10)
	first := versions(batchPut(t, h, hallID, body))[key]
	if again := versions(batchPut(t, h, hallID, body))[key]; !again.Equal(first) {
		t.Errorf("the repeat wrote again: %v, first %v", again, first)
	}
	if code, done, v := ask(hallID, op); code != http.StatusOK || !done || !v[key].Equal(first) {
		t.Errorf("after: %d %v %v, want %v", code, done, v, first)
	}
	// Bound to its hall; a refused batch leaves nothing behind.
	other, _ := mkHallWithSpots(t, h, 0)
	if _, done, _ := ask(other, op); done {
		t.Error("another hall knows the batch")
	}
	bad := strings.Repeat("0b", 16)
	rec := batchPut(t, h, hallID, map[string]any{"op": bad, "spots": []map[string]any{
		{"id": ids[0], "geometry": map[string]any{"x": 9, "y": 9, "w": 2, "h": 2}, "expect_version": "2000-01-01T00:00:00Z"}}})
	wantConflict(t, "outdated", rec, "changed")
	if _, done, _ := ask(hallID, bad); done {
		t.Error("a refused batch counts as carried out")
	}
	for _, name := range []string{"x", op + "0", strings.ToUpper(op)} {
		if code, _, _ := ask(hallID, name); code != http.StatusBadRequest {
			t.Errorf("op %q: %d", name, code)
		}
	}
	if rec := batchPut(t, h, hallID, map[string]any{"op": "x", "spots": body["spots"]}); rec.Code != http.StatusBadRequest {
		t.Errorf("invalid op: %d", rec.Code)
	}
	if code, _, _ := ask(1<<40, op); code != http.StatusNotFound {
		t.Errorf("unknown hall: %d", code)
	}
}

// Undo of an arrangement puts a vehicle back only as long as its removal by that
// arrangement is the last thing that happened to it; otherwise nothing is taken back.
func TestBatchUndoBoundToItsRemoval(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Batch-Undo", `{}`)
	hall := strconv.FormatInt(hallID, 10)
	other := testSpot(t, h, hallID, "Nachbar", `{"x":20,"y":1,"w":5,"h":2}`)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(x int) int64 {
		t.Helper()
		w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall,
			`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":5,"h":2}}`)
		var got struct {
			ID int64 `json:"id"`
		}
		if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("place: %d %s", w.Code, w.Body.String())
		}
		return got.ID
	}
	remove := func(spot int64) {
		t.Helper()
		if rec := batchPut(t, h, hallID, map[string]any{"remove": []map[string]any{{"id": spot, "vehicle_id": vid}}}); rec.Code != http.StatusOK {
			t.Fatalf("remove: %d %s", rec.Code, rec.Body.String())
		}
	}
	undo := func(spot int64) *httptest.ResponseRecorder {
		return batchPut(t, h, hallID, map[string]any{
			"spots": []map[string]any{{"id": other, "geometry": map[string]any{"x": 30, "y": 1, "w": 5, "h": 2}}},
			"place": []map[string]any{{"vehicle_id": vid, "undo_of_spot": spot, "geometry": map[string]any{"x": 1, "y": 1, "w": 5, "h": 2}}}})
	}
	first := place(1)
	remove(first)
	second := place(10)
	remove(second)
	wantConflict(t, "superseded undo", undo(first), "changed")
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, other).Scan(&x); err != nil || x != 20 {
		t.Errorf("the refused undo moved the neighbor: x=%v err=%v", x, err)
	}
	if rec := undo(second); rec.Code != http.StatusOK {
		t.Errorf("undo of the last removal: %d %s", rec.Code, rec.Body.String())
	}
}

// The overview answers whatever a hall has stored, with the figure the hall view shows.
func TestOccupancyAreaOfOddLayouts(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	floor := `"floor":[[0,0],[10,0],[10,8],[0,8]]`
	null := testHall(t, h, garage, "Null", `{`+floor+`,"excl":[{"kind":"lane","x":0,"y":3,"w":10,"h":null}]}`)
	huge := testHall(t, h, garage, "Riesig", `{"Wm":1e200,"Hm":1e200}`)
	full := testHall(t, h, garage, "Voll", `{`+floor+`,"excl":[{"kind":"maint","x":-1,"y":-1,"w":20,"h":20}]}`)
	testSpot(t, h, full, "Zu groß", `{"x":1,"y":1,"w":1e200,"h":1e200}`)
	rec := httptest.NewRecorder()
	h.Occupancy(rec, httptest.NewRequest(http.MethodGet, "/api/occupancy", nil))
	var got struct {
		Halls []struct {
			HallID int64    `json:"hall_id"`
			ParkM2 *float64 `json:"park_m2"`
		} `json:"halls"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("%d, unreadable: %v", rec.Code, err)
	}
	park := map[int64]*float64{}
	for _, x := range got.Halls {
		park[x.HallID] = x.ParkM2
	}
	if p := park[null]; p == nil || *p != 79.5 {
		t.Errorf("null size: %v, want 79.5", p)
	}
	if p := park[huge]; p != nil {
		t.Errorf("huge: %v, want none", *p)
	}
	if _, ok := park[full]; !ok {
		t.Error("hall missing")
	}
}
