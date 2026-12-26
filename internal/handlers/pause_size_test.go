package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"
)

// A vehicle that gave up its spot gets it back only if it is still as large as when it left: the
// spot has the former size, and only the plan can tell whether the new one fits there. Otherwise
// it stays unplaced, the spot as it is, and the answer names the reason and the hall of the spot.
func TestPauseReturnComparesTheSize(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	exec := func(t *testing.T, sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// The one way a size of its own is written.
	measure := func(t *testing.T, vid int64, length, width, height string) {
		t.Helper()
		body := fmt.Sprintf(`{"length_m":%s,"width_m":%s,"height_m":%s,"weight_t":null}`, length, width, height)
		if w := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", strconv.FormatInt(vid, 10), body); w.Code != http.StatusOK {
			t.Fatalf("dimensions: %d %s", w.Code, w.Body.String())
		}
	}
	tariff := func(t *testing.T, vid int64, length, width any) {
		t.Helper()
		exec(t, `UPDATE categories SET default_length_m=$2, default_width_m=$3 WHERE id=(SELECT category_id FROM vehicles WHERE id=$1)`, vid, length, width)
	}
	own := func(t *testing.T, vid int64) { t.Helper(); measure(t, vid, "6", "2.2", "null") }
	byTariff := func(t *testing.T, vid int64) { t.Helper(); tariff(t, vid, 6, 2.2) }
	unknown := func(t *testing.T, vid int64) { t.Helper(); tariff(t, vid, nil, nil) }

	for _, tc := range []struct {
		name         string
		before, away func(t *testing.T, vid int64)
		want         string // relink_refused; "" means it stands on its spot again
	}{
		{"unchanged", own, func(*testing.T, int64) {}, ""},
		{"measured anew", own, func(t *testing.T, vid int64) { measure(t, vid, "7.35", "2.2", "null") }, "resized"},
		{"wider only", own, func(t *testing.T, vid int64) { measure(t, vid, "6", "2.21", "null") }, "resized"},
		{"higher only", own, func(t *testing.T, vid int64) { measure(t, vid, "6", "2.2", "3.1") }, ""},
		{"changed and back again", own, func(t *testing.T, vid int64) {
			measure(t, vid, "7", "2.2", "null")
			measure(t, vid, "6", "2.2", "null")
		}, ""},
		{"size of its own given up for the tariff's", func(t *testing.T, vid int64) { tariff(t, vid, 5, 2); own(t, vid) },
			func(t *testing.T, vid int64) { measure(t, vid, "null", "null", "null") }, "resized"},
		{"the tariff's, unchanged", byTariff, func(*testing.T, int64) {}, ""},
		{"the tariff's changed", byTariff, func(t *testing.T, vid int64) { tariff(t, vid, 7, 2.2) }, "resized"},
		{"measured for the first time", byTariff, func(t *testing.T, vid int64) { measure(t, vid, "6.4", "2.2", "null") }, "resized"},
		{"measured as large as the tariff said", byTariff, func(t *testing.T, vid int64) { measure(t, vid, "6", "2.2", "null") }, ""},
		// Without either the plan draws the size of its type: 4.5 × 1.9 m here.
		{"known to nobody, unchanged", unknown, func(*testing.T, int64) {}, ""},
		{"known to nobody, then measured", unknown, func(t *testing.T, vid int64) { measure(t, vid, "6", "2.2", "null") }, "resized"},
		{"known to nobody, then measured as the plan drew it", unknown, func(t *testing.T, vid int64) { measure(t, vid, "4.5", "1.9", "null") }, ""},
		// A pause begun under an older version: nobody noted the size, so it goes back as it did there.
		{"pause of an older version", own, func(t *testing.T, vid int64) {
			exec(t, `UPDATE vehicle_pauses SET prev_length_m=NULL, prev_width_m=NULL WHERE vehicle_id=$1`, vid)
			measure(t, vid, "7", "2.2", "null")
		}, ""},
		// Or only one of the two was known at the update: that one counts.
		{"only its length known, and that is another one", own, func(t *testing.T, vid int64) {
			exec(t, `UPDATE vehicle_pauses SET prev_width_m=NULL WHERE vehicle_id=$1`, vid)
			measure(t, vid, "7", "2.2", "null")
		}, "resized"},
		{"only its width known, and that is another one", own, func(t *testing.T, vid int64) {
			exec(t, `UPDATE vehicle_pauses SET prev_length_m=NULL WHERE vehicle_id=$1`, vid)
			measure(t, vid, "6", "2.4", "null")
		}, "resized"},
		{"only its length known, and the width is another one", own, func(t *testing.T, vid int64) {
			exec(t, `UPDATE vehicle_pauses SET prev_width_m=NULL WHERE vehicle_id=$1`, vid)
			measure(t, vid, "6", "2.4", "null")
		}, ""},
		{"somebody else stands there", own, func(t *testing.T, vid int64) {
			_, other := pauseFixture(t, h)
			exec(t, `UPDATE vehicles SET spot_id=(SELECT prev_spot_id FROM vehicle_pauses WHERE vehicle_id=$2) WHERE id=$1`, other, vid)
			measure(t, vid, "7", "2.2", "null") // the old spot is no offer then, whatever the size
		}, "taken"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The three ways share what they do with the spot and say about it: one case each for back
			// and for every reason not to be back.
			ways := []string{"return"}
			if tc.name == "unchanged" || tc.name == "measured anew" || tc.name == "somebody else stands there" {
				ways = append(ways, "return on the same day", "delete")
			}
			for _, how := range ways {
				t.Run(how, func(t *testing.T) {
					spot, vid, _ := pausedOnSpot(t, h)
					tc.before(t, vid)
					p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":false}`)
					if p == nil {
						t.Fatalf("pause: %d %s", code, msg)
					}
					tc.away(t, vid)
					stand := func() (geom string, version time.Time, hall int64) {
						t.Helper()
						if err := h.Pool.QueryRow(ctx, `SELECT geometry::text, updated_at, hall_id FROM spots WHERE id=$1`, spot).Scan(&geom, &version, &hall); err != nil {
							t.Fatal(err)
						}
						return geom, version, hall
					}
					geom, version, hall := stand()
					id := strconv.FormatInt(p.ID, 10)
					var w *httptest.ResponseRecorder
					if how == "delete" {
						w = callJSONRaw(h, h.DeletePause, http.MethodDelete, "/api/vehicle-pauses/x", id, "")
					} else {
						on := map[string]string{"return": "2026-07-12", "return on the same day": "2026-07-10"}[how]
						w = callJSONRaw(h, h.ReturnFromPause, http.MethodPost, "/api/vehicle-pauses/x/return", id, `{"on":"`+on+`"}`)
					}
					var got struct {
						Removed       bool   `json:"removed"`
						Deleted       bool   `json:"deleted"`
						VehicleID     int64  `json:"vehicle_id"`
						PrevSpotID    int64  `json:"prev_spot_id"`
						Relinked      bool   `json:"relinked"`
						RelinkRefused string `json:"relink_refused"`
						PrevHallID    *int64 `json:"prev_hall_id"`
					}
					if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
						t.Fatalf("%s: %d %s", how, w.Code, w.Body.String())
					}
					if got.Removed != (how == "return on the same day") || got.Deleted != (how == "delete") || got.VehicleID != vid || got.PrevSpotID != spot {
						t.Errorf("answer %s, want what was done with vehicle %d and its spot %d", w.Body.String(), vid, spot)
					}
					if got.Relinked != (tc.want == "") || got.RelinkRefused != tc.want {
						t.Errorf("answer %s, want relink_refused %q", w.Body.String(), tc.want)
					}
					if (got.PrevHallID != nil) != (tc.want != "") || (got.PrevHallID != nil && *got.PrevHallID != hall) {
						t.Errorf("hall of the spot in the answer: %v, want %d only with a refusal", got.PrevHallID, hall)
					}
					now := spotOf(t, h, vid)
					if stands := now != nil && *now == spot; stands != (tc.want == "") || (!stands && now != nil) {
						t.Errorf("the vehicle stands on %v, its spot is %d, want it there: %v", now, spot, tc.want == "")
					}
					geomNow, versionNow, _ := stand()
					if geomNow != geom {
						t.Errorf("the spot changed from %s to %s", geom, geomNow)
					}
					if versionNow.Equal(version) != (tc.want != "") {
						t.Errorf("version of the spot %v, before %v: it moves exactly when the vehicle is back on it", versionNow, version)
					}
				})
			}
		})
	}
}

// One that kept its spot, or had none, has nothing to get back: the answers say so.
func TestPauseEndsWithoutASpotToReturnTo(t *testing.T) {
	h := testHandler(t)
	for _, how := range []string{"return", "delete"} {
		_, vid, _ := pausedOnSpot(t, h)
		p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":true}`)
		if p == nil {
			t.Fatalf("pause: %d %s", code, msg)
		}
		id := strconv.FormatInt(p.ID, 10)
		var w *httptest.ResponseRecorder
		if how == "delete" {
			w = callJSONRaw(h, h.DeletePause, http.MethodDelete, "/api/vehicle-pauses/x", id, "")
		} else {
			w = callJSONRaw(h, h.ReturnFromPause, http.MethodPost, "/api/vehicle-pauses/x/return", id, `{"on":"2026-07-12"}`)
		}
		var got map[string]any
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("%s: %d %s", how, w.Code, w.Body.String())
		}
		if prev, told := got["prev_spot_id"]; !told || prev != nil || got["relinked"] != false || got["relink_refused"] != nil || got["prev_hall_id"] != nil {
			t.Errorf("%s: %s, want no spot to return to", how, w.Body.String())
		}
	}
}

// Placed somewhere else while away, it stays there.
func TestPauseReturnLeavesAVehiclePlacedElsewhere(t *testing.T) {
	h := testHandler(t)
	spot, vid, _ := pausedOnSpot(t, h)
	p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":false}`)
	if p == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	var elsewhere int64
	if err := h.Pool.QueryRow(t.Context(), `WITH n AS (INSERT INTO spots (hall_id, label, geometry) SELECT hall_id, 'R2', '{"x":9,"y":1,"w":2,"h":5}' FROM spots WHERE id=$1 RETURNING id)
		UPDATE vehicles SET spot_id=(SELECT id FROM n) WHERE id=$2 RETURNING spot_id`, spot, vid).Scan(&elsewhere); err != nil {
		t.Fatal(err)
	}
	w := callJSONRaw(h, h.ReturnFromPause, http.MethodPost, "/api/vehicle-pauses/x/return", strconv.FormatInt(p.ID, 10), `{"on":"2026-07-12"}`)
	var got map[string]any
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got["relinked"] != false || got["relink_refused"] != "elsewhere" {
		t.Fatalf("return: %d %s, want relink_refused elsewhere", w.Code, w.Body.String())
	}
	if now := spotOf(t, h, vid); now == nil || *now != elsewhere {
		t.Fatalf("the vehicle stands on %v, want it left on %d", now, elsewhere)
	}
}

// Pauses that run while the version arrives that notes the size: they get the size of today, where
// one is known, so what changes from then on is noticed.
func TestPauseSizeMigrationNotesRunningPauses(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	// Temporary tables stand before the real ones: the migration only sees these.
	if _, err := tx.Exec(ctx, `
		CREATE TEMP TABLE categories(id bigint, default_length_m numeric(6,2), default_width_m numeric(6,2));
		CREATE TEMP TABLE vehicles(id bigint, category_id bigint, length_m numeric(6,2), width_m numeric(6,2));
		CREATE TEMP TABLE vehicle_pauses(id bigint, vehicle_id bigint, ended boolean, prev_spot_id bigint);
		INSERT INTO categories VALUES (1, 6.1, 2.3), (2, NULL, NULL);
		INSERT INTO vehicles VALUES (1, 1, 7.25, 2.4), (2, 1, NULL, NULL), (3, 1, 7.25, NULL), (4, 2, NULL, NULL);
		INSERT INTO vehicle_pauses VALUES (11, 1, false, 5), (12, 2, false, 5), (13, 3, false, 5), (14, 4, false, 5), (15, 1, true, 5), (16, 1, false, NULL)`); err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile("../database/migrations/110_pause_prev_size.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, string(migration)); err != nil {
		t.Fatal(err)
	}
	var got string
	if err := tx.QueryRow(ctx, `SELECT string_agg(id || ':' || COALESCE(prev_length_m::text, '-') || 'x' || COALESCE(prev_width_m::text, '-'), ' ' ORDER BY id) FROM vehicle_pauses`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if want := "11:7.25x2.40 12:6.10x2.30 13:7.25x2.30 14:-x- 15:-x- 16:-x-"; got != want {
		t.Fatalf("sizes noted: %s, want %s", got, want)
	}
}
