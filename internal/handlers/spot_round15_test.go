package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/usermsg"
)

// A pause that gives up its spot gives the spot a new version; the layout save
// moves every spot of the hall with an origin shift, or none; the trail compares
// geometries as documents.

func spotUpdatedAt(t *testing.T, h *Handler, spot int64) time.Time {
	t.Helper()
	var v time.Time
	if err := h.Pool.QueryRow(context.Background(), `SELECT updated_at FROM spots WHERE id=$1`, spot).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestPauseReleaseAdvancesSpotVersion(t *testing.T) {
	h := testHandler(t)
	spot, vid, _ := pausedOnSpot(t, h)
	before := spotUpdatedAt(t, h, spot)
	if p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":false}`); p == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	if s := spotOf(t, h, vid); s != nil {
		t.Fatalf("the vehicle still stands on %d", *s)
	}
	if after := spotUpdatedAt(t, h, spot); !after.After(before) {
		t.Fatalf("spot version %v after the release, was %v: a review of the occupied footprint would still pass", after, before)
	}
	// Holding the spot changes nothing about it.
	held, vid2, _ := pausedOnSpot(t, h)
	before = spotUpdatedAt(t, h, held)
	if p, code, msg := startPause(t, h, vid2, `{"from":"2026-07-10","hold_spot":true}`); p == nil {
		t.Fatalf("pause holding the spot: %d %s", code, msg)
	}
	if after := spotUpdatedAt(t, h, held); !after.Equal(before) {
		t.Fatalf("a held spot got a new version: %v, was %v", after, before)
	}
}

func TestLayoutSaveShiftMovesEverySpot(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	f := newBatchFixture(t, h)
	hall := idStr(f.hall)
	save := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", hall, body)
	}
	spotY := func(spot int64) float64 {
		var y float64
		if err := h.Pool.QueryRow(ctx, `SELECT (geometry->>'y')::float FROM spots WHERE id=$1`, spot).Scan(&y); err != nil {
			t.Fatal(err)
		}
		return y
	}
	vTaken := planSpotVersion(t, h, f.hall, f.taken)
	vFree := planSpotVersion(t, h, f.hall, f.free)
	// Placed by another session after this planner loaded the plan: the planner
	// does not know it, the shift must move it all the same.
	late := testSpot(t, h, f.hall, "L", `{"x":1.1,"y":20,"w":2,"h":5,"rot":0}`)
	vLate := planSpotVersion(t, h, f.hall, late)
	before := f.state(t, h)
	body := func(versionTaken string) string {
		return `{"name":"Anordnen","geometry":{"Wm":41},"rev":0,"shift":{"dx":0.2,"dy":-0.5},"spots":[
			{"id":` + idStr(f.taken) + `,"geometry":{"x":5,"y":3,"w":2,"h":5,"rot":0},"expect_version":"` + versionTaken + `","vehicle_id":` + idStr(f.vidA) + `}]}`
	}
	// A refused entry: nothing shifted, the layout not saved.
	wantConflict(t, "a spot moved since", save(body("2020-01-01T00:00:00Z")), "changed")
	if after := f.state(t, h); after != before || hallRev(t, h, f.hall) != 0 {
		t.Fatalf("refused shift wrote something (rev %d)\nbefore %s\nafter  %s", hallRev(t, h, f.hall), before, after)
	}
	if c := save(strings.Replace(body(vTaken), `"rev":0,`, ``, 1)).Code; c != http.StatusBadRequest {
		t.Fatalf("shift without rev: %d, want 400", c)
	}
	if c := save(strings.Replace(body(vTaken), `"dx":0.2`, `"dx":1e9`, 1)).Code; c != http.StatusBadRequest {
		t.Fatalf("shift out of range: %d, want 400", c)
	}

	w := save(body(vTaken))
	var ok struct {
		Rev          int               `json:"rev"`
		Versions     map[string]string `json:"versions"`
		PrevVersions map[string]string `json:"prev_versions"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &ok) != nil || ok.Rev != 1 {
		t.Fatalf("layout save with shift: %d %s", w.Code, w.Body.String())
	}
	// Every spot moved by the shift (decimal: 1.1 + 0.2 is 1.3); the entry stands
	// where the planner put it, in the new frame.
	for _, c := range []struct {
		spot int64
		x, y float64
	}{{f.held, 30.2, 0.5}, {f.free, 10.2, 0.5}, {late, 1.3, 19.5}, {f.taken, 5, 3}} {
		if x, y := spotX(t, h, c.spot), spotY(c.spot); x != c.x || y != c.y {
			t.Fatalf("spot %d at %v|%v, want %v|%v", c.spot, x, y, c.x, c.y)
		}
	}
	if len(ok.Versions) != 4 || len(ok.PrevVersions) != 4 {
		t.Fatalf("versions %v, prev_versions %v: want all four spots", ok.Versions, ok.PrevVersions)
	}
	for _, s := range []int64{f.held, f.taken, f.free, late} {
		if v := ok.Versions[idStr(s)]; v == "" || v != planSpotVersion(t, h, f.hall, s) {
			t.Fatalf("versions[%d] = %q, plan has %q", s, v, planSpotVersion(t, h, f.hall, s))
		}
	}
	if ok.PrevVersions[idStr(f.free)] != vFree || ok.PrevVersions[idStr(late)] != vLate || ok.PrevVersions[idStr(f.taken)] != vTaken {
		t.Fatalf("prev_versions %v, want the versions before the save", ok.PrevVersions)
	}
	var shifts int
	if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE entity='hall' AND entity_id=$1 AND summary LIKE 'Ursprung verschoben: 4 %'`, f.hall).Scan(&shifts); err != nil || shifts != 1 {
		t.Fatalf("audit of the shift: %d entries (%v)", shifts, err)
	}
	// A shift alone, without spots, moves them as well.
	if w := save(`{"name":"Anordnen","geometry":{"Wm":42},"rev":1,"shift":{"dx":-0.2,"dy":0}}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"prev_versions"`) {
		t.Fatalf("shift without spots: %d %s", w.Code, w.Body.String())
	}
	if x := spotX(t, h, late); x != 1.1 {
		t.Fatalf("after the shift back: x %v, want 1.1", x)
	}
}

func TestLayoutSaveSpotLimit(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Viele", `{"Wm":40}`)
	entries := func(n int) string {
		var b strings.Builder
		for i := 1; i <= n; i++ {
			if i > 1 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"id":%d,"geometry":{"x":1,"y":1,"w":2,"h":5,"rot":0}}`, 900000000+i)
		}
		return b.String()
	}
	layout := func(n int) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(hall),
			`{"name":"Viele","geometry":{"Wm":40},"rev":0,"spots":[`+entries(n)+`]}`)
	}
	// Past the auto-arrange cap the layout save still reads its entries (these
	// spots do not exist: 404, not the cap).
	if w := layout(maxBatchSpots + 1); w.Code != http.StatusNotFound {
		t.Fatalf("layout save with %d entries: %d %s, want 404 for the unknown spots", maxBatchSpots+1, w.Code, w.Body.String())
	}
	w := layout(maxLayoutSaveSpots + 1)
	var body map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if w.Code != http.StatusBadRequest || body["code"] != "too_many_spots" || body["count"] != float64(maxLayoutSaveSpots+1) || body["limit"] != float64(maxLayoutSaveSpots) {
		t.Fatalf("layout save past its limit: %d %s", w.Code, w.Body.String())
	}
	if hallRev(t, h, hall) != 0 {
		t.Fatal("a refused layout save advanced rev")
	}
	// The batch keeps its own cap and message.
	w = batchCall(h, hall, `{"spots":[`+entries(maxBatchSpots+1)+`]}`)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), usermsg.German("too many spots in one batch")) {
		t.Fatalf("batch past its cap: %d %s", w.Code, w.Body.String())
	}
}

func TestSpotGeometryAuditComparesDocuments(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Protokoll", `{"Wm":20,"Hm":10}`)
	spot := testSpot(t, h, hall, "P1", `{"x":1,"y":1,"w":3,"h":5,"rot":0}`)
	lastChanges := func(entity string, id int64) string {
		t.Helper()
		var c *string
		if err := h.Pool.QueryRow(ctx, `SELECT changes::text FROM audit_log WHERE entity=$1 AND entity_id=$2 AND action='update' ORDER BY id DESC LIMIT 1`, entity, id).Scan(&c); err != nil {
			t.Fatal(err)
		}
		if c == nil {
			return ""
		}
		return *c
	}
	update := func(label, geometry string) {
		t.Helper()
		if w := callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", idStr(spot), `{"label":"`+label+`","geometry":`+geometry+`}`); w.Code != http.StatusOK {
			t.Fatalf("update spot: %d %s", w.Code, w.Body.String())
		}
	}
	// Same size, other value: the trail notes the change.
	update("P1", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	if c := lastChanges("spot", spot); !strings.Contains(c, `"geometry"`) || !strings.Contains(c, "geändert") {
		t.Fatalf("w 3 → 2 left no geometry change in the trail: %s", c)
	}
	// Same document in another spelling: no geometry change, only the label.
	update("P2", `{ "rot": 0, "h": 5, "w": 2.0, "y": 1, "x": 1 }`)
	if c := lastChanges("spot", spot); strings.Contains(c, `"geometry"`) || !strings.Contains(c, `"label"`) {
		t.Fatalf("an unchanged geometry was recorded: %s", c)
	}
	// The layout save, with spots, compares the floor plan the same way.
	v := planSpotVersion(t, h, hall, spot)
	w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(hall),
		`{"name":"Protokoll","geometry":{ "Hm": 10, "Wm": 20 },"rev":0,"spots":[{"id":`+idStr(spot)+`,"geometry":{"x":4,"y":1,"w":2,"h":5,"rot":0},"expect_version":"`+v+`"}]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("layout save: %d %s", w.Code, w.Body.String())
	}
	if c := lastChanges("hall", hall); strings.Contains(c, "floor_plan") {
		t.Fatalf("an unchanged floor plan was recorded: %s", c)
	}
	w = callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(hall),
		`{"name":"Protokoll","geometry":{"Wm":20,"Hm":11},"rev":1,"spots":[]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("layout save: %d %s", w.Code, w.Body.String())
	}
	if c := lastChanges("hall", hall); !strings.Contains(c, "floor_plan") || !strings.Contains(c, "geändert") {
		t.Fatalf("Hm 10 → 11 left no floor plan change in the trail: %s", c)
	}
}

func TestGeometryAudit(t *testing.T) {
	for _, c := range []struct {
		a, b string
		same bool
	}{
		{`{"w":3}`, `{"w":2}`, false},
		{`{"x":1,"w":2}`, `{"w": 2.0, "x": 1}`, true},
		{``, `null`, true},
		{``, `{}`, false},
		{`{"a":[1,2]}`, `{"a":[2,1]}`, false},
	} {
		before, after := geometryAudit([]byte(c.a), []byte(c.b))
		if (before == after) != c.same {
			t.Errorf("%s → %s: %q / %q, same=%v", c.a, c.b, before, after, c.same)
		}
	}
}
