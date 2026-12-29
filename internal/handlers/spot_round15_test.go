package handlers

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/usermsg"
)

// A pause that gives up its spot gives the spot a new version; a hall save writes
// no spots; the trail compares geometries as documents.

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

// A hall save writes the hall alone. A browser tab with a planner of before December 2026 also
// sends spots, or an origin shift for all of them: then nothing at all is saved, for the floor
// alone would leave the spots in the old coordinate frame.
func TestLayoutSaveRefusesSpots(t *testing.T) {
	h := testHandler(t)
	f := newBatchFixture(t, h)
	before := f.state(t, h)
	for _, more := range []string{`"shift":{"dx":0.2,"dy":-0.5}`, `"spots":[]`,
		`"spots":[{"id":` + idStr(f.free) + `,"geometry":{"x":11,"y":1,"w":2,"h":5,"rot":0}}]`} {
		w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(f.hall), `{"name":"Anordnen","geometry":{"Wm":41},"rev":0,`+more+`}`)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s, want 400", more, w.Code, w.Body.String())
		}
		if after := f.state(t, h); after != before || hallRev(t, h, f.hall) != 0 {
			t.Fatalf("%s: something was saved (rev %d)\nbefore %s\nafter  %s", more, hallRev(t, h, f.hall), before, after)
		}
	}
}

func TestBatchSpotLimit(t *testing.T) {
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
	// These spots do not exist: 404, not the cap.
	if w := batchCall(h, hall, `{"spots":[`+entries(maxBatchSpots)+`]}`); w.Code != http.StatusNotFound {
		t.Fatalf("batch at its cap: %d %s, want 404 for the unknown spots", w.Code, w.Body.String())
	}
	w := batchCall(h, hall, `{"spots":[`+entries(maxBatchSpots+1)+`]}`)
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
	// The layout save compares the floor plan the same way.
	w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(hall),
		`{"name":"Protokoll","geometry":{ "Hm": 10, "Wm": 20 },"rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("layout save: %d %s", w.Code, w.Body.String())
	}
	if c := lastChanges("hall", hall); strings.Contains(c, "floor_plan") {
		t.Fatalf("an unchanged floor plan was recorded: %s", c)
	}
	w = callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", idStr(hall),
		`{"name":"Protokoll","geometry":{"Wm":20,"Hm":11},"rev":1}`)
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
