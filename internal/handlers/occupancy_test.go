package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Exercises the occupancy SQL (joins + FILTER) against the real schema and checks
// the response invariants. Runs only when PARKRR_TEST_DATABASE_URL is set.
func TestOccupancy(t *testing.T) {
	h := testHandler(t)

	w := httptest.NewRecorder()
	h.Occupancy(w, httptest.NewRequest(http.MethodGet, "/api/occupancy", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}

	var resp struct {
		Active int `json:"active"`
		Placed int `json:"placed"`
		Halls  []struct {
			HallID     int64  `json:"hall_id"`
			Name       string `json:"name"`
			GarageName string `json:"garage_name"`
			Placed     int    `json:"placed"`
		} `json:"halls"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Halls == nil {
		t.Error("halls must be an array, not null")
	}
	if resp.Placed > resp.Active {
		t.Errorf("invariant broken: placed (%d) > active (%d)", resp.Placed, resp.Active)
	}
	sum := 0
	for _, hh := range resp.Halls {
		if hh.Placed < 0 {
			t.Errorf("hall %d: negative placed", hh.HallID)
		}
		sum += hh.Placed
	}
	if sum > resp.Active {
		t.Errorf("sum of per-hall placed (%d) exceeds active (%d)", sum, resp.Active)
	}
}

// TestRecordOccupancySnapshot: the background loop writes today's snapshot via this
// method (so the dashboard GET stays a pure read, finding L-02). The per-day upsert
// is idempotent — calling it twice leaves exactly one row for today.
func TestRecordOccupancySnapshot(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	if err := h.RecordOccupancySnapshot(ctx); err != nil {
		t.Fatalf("first snapshot: %v", err)
	}
	if err := h.RecordOccupancySnapshot(ctx); err != nil {
		t.Fatalf("second snapshot: %v", err)
	}
	var n int
	if err := h.Pool.QueryRow(ctx,
		`SELECT count(*) FROM occupancy_snapshots WHERE day = CURRENT_DATE`).Scan(&n); err != nil {
		t.Fatalf("query snapshot: %v", err)
	}
	if n != 1 {
		t.Errorf("expected exactly 1 snapshot row for today (idempotent upsert), got %d", n)
	}
}

// TestOccupancyFootprints: the hall miniatures get the outline keys and one
// footprint per spot, with the active vehicle on it — never the plan's background,
// walls or other planner data, and no vehicle id for an archived vehicle.
func TestOccupancyFootprints(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	tag := fmt.Sprintf("%d", time.Now().UnixNano())
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	var pid, catID, garageID, hallID int64
	must(h.Pool.QueryRow(ctx, `INSERT INTO persons (first_name, last_name) VALUES ('Mini', 'Integration') RETURNING id`).Scan(&pid))
	must(h.Pool.QueryRow(ctx, `INSERT INTO categories (name, default_monthly_cost, default_yearly_cost, default_length_m, default_width_m)
	                           VALUES ($1, 20, 200, 5.5, 2.2) RETURNING id`, "Mini-"+tag).Scan(&catID))
	must(h.Pool.QueryRow(ctx, `INSERT INTO garages (name) VALUES ($1) RETURNING id`, "Mini-Garage-"+tag).Scan(&garageID))
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=NULL WHERE person_id=$1`, pid)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM vehicles WHERE person_id=$1`, pid)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM garages WHERE id=$1`, garageID)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM categories WHERE id=$1`, catID)
	})
	must(h.Pool.QueryRow(ctx, `INSERT INTO halls (garage_id, name, geometry) VALUES ($1, 'Mini', $2) RETURNING id`, garageID,
		`{"Wm":14,"Hm":9,"shape":"rect","floor":[[0,0],[14,0],[14,9],[0,9]],"walls":[[0,0,14,0]],"underlay":{"name":"hallenplan.pdf","opacity":0.4},"park":126}`).Scan(&hallID))
	spot := func(label, geom string) int64 {
		t.Helper()
		var id int64
		must(h.Pool.QueryRow(ctx, `INSERT INTO spots (hall_id, label, geometry) VALUES ($1, $2, $3) RETURNING id`, hallID, label+tag, geom).Scan(&id))
		return id
	}
	vehicle := func(spotID int64, archived bool) int64 {
		t.Helper()
		var id int64
		must(h.Pool.QueryRow(ctx, `INSERT INTO vehicles (person_id, category_id, label, billing_period, rate, start_date, status, spot_id, archived)
		                           VALUES ($1, $2, 'Mini', 'monthly', 20, '2026-01-01', 'stored', $3, $4) RETURNING id`, pid, catID, spotID, archived).Scan(&id))
		return id
	}
	active := vehicle(spot("aktiv", `{"x":1,"y":1,"w":6,"h":2.4,"rot":0,"status":"busy"}`), false)
	vehicle(spot("archiv", `{"x":8,"y":1}`), true)
	spot("leer", `{"x":8,"y":5,"w":5,"h":2}`)

	w := httptest.NewRecorder()
	h.Occupancy(w, httptest.NewRequest(http.MethodGet, "/api/occupancy", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var resp struct {
		Halls []struct {
			HallID   int64          `json:"hall_id"`
			Geometry map[string]any `json:"geometry"`
			Spots    []struct {
				VehicleID   *int64             `json:"vehicle_id"`
				Geometry    map[string]float64 `json:"geometry"`
				LengthM     *float64           `json:"length_m"`
				WidthM      *float64           `json:"width_m"`
				VehicleType string             `json:"vehicle_type"`
			} `json:"spots"`
		} `json:"halls"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, hall := range resp.Halls {
		if hall.Spots == nil {
			t.Errorf("hall %d: spots must be an array, not null", hall.HallID)
		}
		if hall.HallID != hallID {
			continue
		}
		for _, key := range []string{"Wm", "Hm", "shape", "floor"} {
			if _, ok := hall.Geometry[key]; !ok {
				t.Errorf("outline key %q missing: %v", key, hall.Geometry)
			}
		}
		for _, key := range []string{"walls", "underlay", "park"} {
			if _, ok := hall.Geometry[key]; ok {
				t.Errorf("planner key %q must not reach the miniature: %v", key, hall.Geometry)
			}
		}
		if len(hall.Spots) != 3 {
			t.Fatalf("spots = %+v, want 3", hall.Spots)
		}
		withVehicle := 0
		for _, s := range hall.Spots {
			if s.VehicleID != nil {
				withVehicle++
				if *s.VehicleID != active || s.Geometry["x"] != 1 || s.Geometry["w"] != 6 || s.Geometry["h"] != 2.4 {
					t.Errorf("active footprint = %+v", s)
				}
				if _, ok := s.Geometry["status"]; ok {
					t.Errorf("only position and size belong to a footprint: %v", s.Geometry)
				}
			}
		}
		if withVehicle != 1 {
			t.Errorf("%d footprints carry a vehicle, want 1 (the archived one must not)", withVehicle)
		}
		// The archived vehicle's spot has no size of its own; the tariff default is the fallback.
		for _, s := range hall.Spots {
			if _, hasW := s.Geometry["w"]; !hasW && (s.LengthM == nil || *s.LengthM != 5.5) {
				t.Errorf("spot without size lacks the tariff fallback: %+v", s)
			}
		}
		return
	}
	t.Fatalf("hall %d missing from occupancy", hallID)
}
