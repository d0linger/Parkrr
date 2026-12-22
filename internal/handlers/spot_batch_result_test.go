package handlers

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// A named batch is carried out once. Repeated, it is answered with the first result, and
// the result can be asked for: a client whose answer got lost still has its way back.
func TestNamedSpotBatchResult(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 2)
	op := strings.Repeat("0a", 16)
	ask := func(hall int64, op string) (int, bool, map[string]time.Time) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/halls/x/spots/batches/x/settle", nil)
		req.SetPathValue("id", strconv.FormatInt(hall, 10))
		req.SetPathValue("op", op)
		rec := httptest.NewRecorder()
		h.SettleSpotBatch(rec, req)
		var got struct {
			Done     bool                 `json:"done"`
			Versions map[string]time.Time `json:"versions"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		return rec.Code, got.Done, got.Versions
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
	// Settled before it arrived, a batch is refused for good and writes nothing.
	late := strings.Repeat("0c", 16)
	for range 2 {
		if code, done, _ := ask(hallID, late); code != http.StatusOK || done {
			t.Fatalf("not arrived: %d %v", code, done)
		}
	}
	// However long ago: neither is forgotten when another batch is written or settled.
	if _, err := h.Pool.Exec(t.Context(), `UPDATE hall_spot_batches SET created_at = now() - interval '1 year' WHERE hall_id=$1`, hallID); err != nil {
		t.Fatal(err)
	}
	versions(batchPut(t, h, hallID, map[string]any{"op": strings.Repeat("0d", 16), "spots": []map[string]any{{"id": ids[1], "geometry": map[string]any{"x": 20, "y": 20, "w": 2, "h": 2}}}}))
	if code, done, _ := ask(hallID, strings.Repeat("0e", 16)); code != http.StatusOK || done {
		t.Fatalf("another one settled: %d %v", code, done)
	}
	if _, done, v := ask(hallID, op); !done || !v[key].Equal(first) {
		t.Errorf("a year later: %v %v, want %v", done, v, first)
	}
	wantConflict(t, "late", batchPut(t, h, hallID, map[string]any{"op": late, "hall_rev": 99, "spots": []map[string]any{
		{"id": ids[0], "geometry": map[string]any{"x": 9, "y": 9, "w": 2, "h": 2}}}}), "cancelled")
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, ids[0]).Scan(&x); err != nil || x != 5 {
		t.Errorf("the cancelled batch wrote: x=%v err=%v", x, err)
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

// Cancellations can be asked for without anything having been written: a hall keeps the newest
// ones only. What was carried out stays.
func TestSettleSpotBatchKeepsTheNewest(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	other, _ := mkHallWithSpots(t, h, 0)
	carried := strings.Repeat("0a", 16)
	if rec := batchPut(t, h, hallID, map[string]any{"op": carried, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 5, "y": 5, "w": 2, "h": 2}}}}); rec.Code != http.StatusOK {
		t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := h.Pool.Exec(t.Context(), `UPDATE hall_spot_batches SET created_at = now() - interval '2 years' WHERE hall_id=$1`, hallID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(t.Context(),
		`INSERT INTO hall_spot_batches (hall_id, op, versions, placed, cancelled, created_at)
		 SELECT hall, lpad(to_hex(n), 32, '0'), '{}', '[]', true, now() - n * interval '1 minute' FROM unnest($1::bigint[]) hall, generate_series(1, $2::int) n`,
		[]int64{hallID, other}, maxCancelledBatches); err != nil {
		t.Fatal(err)
	}
	late := strings.Repeat("0c", 16)
	if rec := callJSONRaw(h, func(w http.ResponseWriter, r *http.Request) { r.SetPathValue("op", late); h.SettleSpotBatch(w, r) }, http.MethodPost, "/", strconv.FormatInt(hallID, 10), ""); rec.Code != http.StatusOK {
		t.Fatalf("settle: %d %s", rec.Code, rec.Body.String())
	}
	state := func(hall int64) (cancelled int, oldest, newest, stays bool) {
		t.Helper()
		if err := h.Pool.QueryRow(t.Context(),
			`SELECT count(*) FILTER (WHERE cancelled), COALESCE(bool_or(op = lpad(to_hex($2::int), 32, '0')), false), COALESCE(bool_or(op=$3), false), COALESCE(bool_or(op=$4 AND NOT cancelled), false)
			   FROM hall_spot_batches WHERE hall_id=$1`, hall, maxCancelledBatches, late, carried).Scan(&cancelled, &oldest, &newest, &stays); err != nil {
			t.Fatal(err)
		}
		return
	}
	if n, oldest, newest, stays := state(hallID); n != maxCancelledBatches || oldest || !newest || !stays {
		t.Errorf("%d cancelled, oldest kept %v, newest kept %v, carried out kept %v", n, oldest, newest, stays)
	}
	if n, oldest, _, _ := state(other); n != maxCancelledBatches || !oldest {
		t.Errorf("another hall: %d cancelled, oldest kept %v", n, oldest)
	}
}

// A batch and the question what became of it at the same time: carried out and said so, or
// refused and said so.
func TestSettleSpotBatchRace(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	for i := range 20 {
		op := fmt.Sprintf("%032x", i+1)
		var put, settled *httptest.ResponseRecorder
		var wg sync.WaitGroup
		wg.Go(func() {
			put = batchPut(t, h, hallID, map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": i, "y": 5, "w": 2, "h": 2}}}})
		})
		wg.Go(func() {
			req := httptest.NewRequest(http.MethodPost, "/api/halls/x/spots/batches/x/settle", nil)
			req.SetPathValue("id", strconv.FormatInt(hallID, 10))
			req.SetPathValue("op", op)
			settled = httptest.NewRecorder()
			h.SettleSpotBatch(settled, req)
		})
		wg.Wait()
		var got struct {
			Done bool `json:"done"`
		}
		if err := json.Unmarshal(settled.Body.Bytes(), &got); err != nil || settled.Code != http.StatusOK || got.Done != (put.Code == http.StatusOK) || (!got.Done && put.Code != http.StatusConflict) {
			t.Fatalf("batch %d %s, settled %d %s", put.Code, put.Body.String(), settled.Code, settled.Body.String())
		}
	}
}

// The building plan under a layout is the editors': nobody else is sent it.
func TestBuildingPlanOnlyForEditors(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Unterlage", `{"Wm":9,"plan":{"href":"`+tinyPNGDataURL(t)+`"}}`)
	testHall(t, h, garage, "Leer", `null`)
	for _, c := range []struct {
		user models.User
		want bool
	}{{models.User{IsAdmin: true}, true}, {models.User{Role: models.RoleEditor}, true}, {models.User{Role: models.RoleHall}, false}, {models.User{Role: "viewer"}, false}} {
		for name, read := range map[string]struct {
			fn http.HandlerFunc
			id int64
		}{"plan": {h.GetHallPlan, hall}, "list": {h.ListHalls, garage}} {
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.SetPathValue("id", strconv.FormatInt(read.id, 10))
			rec := httptest.NewRecorder()
			read.fn(rec, req.WithContext(auth.ContextWithUser(req.Context(), &c.user)))
			body := rec.Body.String()
			if rec.Code != http.StatusOK || !strings.Contains(body, `"Wm"`) || strings.Contains(body, "base64") != c.want {
				t.Errorf("%s as %q (admin %v): %d %s", name, c.user.Role, c.user.IsAdmin, rec.Code, body)
			}
		}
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

// The plan names the vehicles that could not be placed again once they are taken off it: the
// end of a settled Pauschale archives a vehicle and leaves it on its spot.
func TestHallPlanNamesClosedVehicles(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Archiv", `{}`)
	testSpot(t, h, hallID, "Leer", `{"x":20,"y":1,"w":5,"h":2}`)
	_, vid, _ := seasonFixture(t, h, "")
	if w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hallID, 10),
		`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":1,"y":1,"w":5,"h":2}}`); w.Code != http.StatusCreated {
		t.Fatalf("place: %d %s", w.Code, w.Body.String())
	}
	for _, archived := range []bool{false, true} {
		if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET archived=$1 WHERE id=$2`, archived, vid); err != nil {
			t.Fatal(err)
		}
		spots, err := spotsOfHall(t.Context(), h.Pool, hallID)
		if err != nil || len(spots) != 2 {
			t.Fatalf("spots: %v %v", spots, err)
		}
		for _, s := range spots {
			if want := archived && s.VehicleID != nil; s.VehicleClosed != want {
				t.Errorf("archived %v: %q closed %v, want %v", archived, s.Label, s.VehicleClosed, want)
			}
		}
	}
}

// Shares nobody can mean are not given, and never wrap around.
func TestAreaPct(t *testing.T) {
	park := func(v float64) *float64 { return &v }
	for _, c := range []struct {
		used float64
		park *float64
		want int // -1: none
	}{{40, park(80), 50}, {40, nil, -1}, {1, park(0.29), -1}, {0.3, park(0.3), 100}, {1e200, park(80), -1}, {math.NaN(), park(80), -1}, {math.Inf(1), park(80), -1}, {math.Inf(-1), park(80), -1}, {-40, park(80), -1}, {0, park(80), 0}} {
		got := areaPct(c.used, c.park)
		if (got == nil) != (c.want < 0) || (got != nil && *got != c.want) {
			t.Errorf("%v of %v: %v, want %d", c.used, c.park, got, c.want)
		}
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
