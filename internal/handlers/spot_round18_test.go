package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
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
	// A vehicle that stands nowhere has no footprint to write.
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	wantConflict(t, "no spot", dims(`{"length_m":5,"width_m":2,"expect_spot_version":"`+before+`",`+foot+`}`), "changed")
}
