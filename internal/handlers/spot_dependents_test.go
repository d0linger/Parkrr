package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

// spotVersion: der Stand eines Platzes, Zeichen für Zeichen wie ihn der Plan liefert.
func spotVersion(t *testing.T, h *Handler, hall, spot int64) string {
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
	t.Fatalf("plan of hall %d does not carry spot %d with updated_at", hall, spot)
	return ""
}

// Ein Platz ohne eigene Maße zeigt die Maße seines Gefährts. Ändern sie sich nach
// der Prüfung, gilt der Platz als geändert: Übernehmen und Versetzen merken es.
func TestVehicleDimensionsCountAsSpotChange(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Maße", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	_, vid, _ := seasonFixture(t, h, "")
	_, free, _ := seasonFixture(t, h, "")
	spot := testSpot(t, h, hall, "M1", `{"x":1,"y":1}`)
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1, length_m=2, width_m=2 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	dims := func(vehicle int64, body string) string {
		t.Helper()
		w := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", strconv.FormatInt(vehicle, 10), body)
		if w.Code != http.StatusOK {
			t.Fatalf("dimensions %s: %d %s", body, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	w := callJSONRaw(h, h.SaveHallDraft, http.MethodPut, "/api/halls/x/draft", id, `{"geometry":{"Wm":20},"base_rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft: %d", w.Code)
	}
	at := savedAt(t, w)
	apply := func(version string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id,
			`{"geometry":{"Wm":30},"rev":0,"seen_at":"`+at+`","spots_seen":[{"id":`+strconv.FormatInt(spot, 10)+`,"version":"`+version+`"}]}`)
	}
	seen := spotVersion(t, h, hall, spot)
	// Was den Umriss nicht berührt, lässt den Platz, wie er ist: dieselben Maße,
	// nur die Höhe, ein Gefährt ohne Platz.
	dims(vid, `{"length_m":2,"width_m":2}`)
	dims(vid, `{"length_m":2,"width_m":2,"height_m":3,"weight_t":1}`)
	dims(free, `{"length_m":9,"width_m":3}`)
	if now := spotVersion(t, h, hall, spot); now != seen {
		t.Fatalf("spot version moved without a change of the footprint: %s, was %s", now, seen)
	}
	// 2 m werden 8 m: der geprüfte Umriss gilt nicht mehr.
	grown := dims(vid, `{"length_m":8,"width_m":2,"height_m":3,"weight_t":1}`)
	// Die Antwort nennt den neuen Stand des Platzes: wer ihn gleich wieder schreibt,
	// braucht ihn für expect_version.
	if want := spotVersion(t, h, hall, spot); !strings.Contains(grown, `"spot_version":"`+want+`"`) {
		t.Fatalf("dimensions answer %s does not name the spot's new version %s", grown, want)
	}
	if w := apply(seen); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"spots_changed"`) {
		t.Fatalf("apply after the vehicle grew: %d %s, want 409 spots_changed", w.Code, w.Body.String())
	}
	if hallRev(t, h, hall) != 0 {
		t.Fatal("refused apply published the layout")
	}
	if w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
		`{"geometry":{"x":3,"y":1},"expect_version":"`+seen+`"}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) {
		t.Fatalf("move with the version from before the change: %d %s, want 409 changed", w.Code, w.Body.String())
	}
	var length float64
	_ = h.Pool.QueryRow(ctx, `SELECT length_m FROM vehicles WHERE id=$1`, vid).Scan(&length)
	if length != 8 {
		t.Fatalf("length %v, want 8", length)
	}
	// Seit der neuen Prüfung unverändert: veröffentlicht.
	if w := apply(spotVersion(t, h, hall, spot)); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":1`) {
		t.Fatalf("apply with the spot as seen: %d %s", w.Code, w.Body.String())
	}
	if c := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/api/vehicles/x/dimensions", "999999999", `{"length_m":4}`).Code; c != http.StatusNotFound {
		t.Fatalf("dimensions of an unknown vehicle: %d, want 404", c)
	}
}

// „Kurz weg“ mit freigegebenem Platz merkt sich den Platz für „Ist zurück“. Wer ihn
// in der Zwischenzeit nutzt und in eine andere Halle zieht, nimmt ihn nicht mit weg,
// und das bedingte Löschen (Undo, „Aus dem Plan nehmen“) lässt ihn stehen.
func TestPausedVehicleKeepsItsSpot(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Ruhezeit", `{}`)
	other := testHall(t, h, garage, "Ruhezeit 2", `{}`)
	_, vidA := pauseFixture(t, h)
	_, vidB := pauseFixture(t, h)
	a, b := strconv.FormatInt(vidA, 10), strconv.FormatInt(vidB, 10)
	assign := func(spot, vehicle int64) {
		t.Helper()
		if w := callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/api/spots/x/vehicle", strconv.FormatInt(spot, 10),
			`{"vehicle_id":`+strconv.FormatInt(vehicle, 10)+`}`); w.Code != http.StatusOK {
			t.Fatalf("assign: %d %s", w.Code, w.Body.String())
		}
	}
	release := func(vehicle int64) *vehiclePause {
		t.Helper()
		p, code, msg := startPause(t, h, vehicle, `{"hold_spot":false}`)
		if p == nil || p.PrevSpotID == nil {
			t.Fatalf("pause that gives the spot up: %d %s %+v", code, msg, p)
		}
		return p
	}
	spotOf := func(vehicle int64) *int64 {
		t.Helper()
		var s *int64
		if err := h.Pool.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id=$1`, vehicle).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	exists := func(spot int64) bool {
		t.Helper()
		var n int
		_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&n)
		return n == 1
	}
	move := func(spot int64, vehicle string, y int) int64 {
		t.Helper()
		w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
			`{"hall_id":`+strconv.FormatInt(other, 10)+`,"geometry":{"x":1,"y":`+strconv.Itoa(y)+`,"w":5,"h":2,"rot":0},"vehicle_id":`+vehicle+`}`)
		var out struct {
			ID int64 `json:"id"`
		}
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &out) != nil || out.ID == spot {
			t.Fatalf("move into the other hall: %d %s", w.Code, w.Body.String())
		}
		return out.ID
	}
	back := func(p *vehiclePause) string {
		t.Helper()
		w := callJSONRaw(h, h.ReturnFromPause, http.MethodPost, "/api/vehicle-pauses/x/return", strconv.FormatInt(p.ID, 10), `{}`)
		if w.Code != http.StatusOK {
			t.Fatalf("Ist zurück: %d %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}

	// A gibt den Platz frei, B nutzt ihn und zieht in die andere Halle.
	spot := testSpot(t, h, hall, "R1", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	assign(spot, vidA)
	p := release(vidA)
	assign(spot, vidB)
	moved := move(spot, b, 1)
	if got := spotOf(vidB); got == nil || *got != moved {
		t.Fatalf("B stands on %v, want the new spot %d", got, moved)
	}
	if !exists(spot) {
		t.Fatal("the move deleted the spot a paused vehicle returns to")
	}
	var prev *int64
	_ = h.Pool.QueryRow(ctx, `SELECT prev_spot_id FROM vehicle_pauses WHERE id=$1`, p.ID).Scan(&prev)
	if prev == nil || *prev != spot {
		t.Fatalf("pause refers to %v, want spot %d", prev, spot)
	}
	// Auch das bedingte Löschen des leeren Platzes lässt ihn stehen.
	seen := "?expect_version=" + url.QueryEscape(spotVersion(t, h, hall, spot))
	del := func(query string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/api/spots/x"+query, strconv.FormatInt(spot, 10), "")
	}
	if w := del(seen + "&expect_empty=1"); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) || !exists(spot) {
		t.Fatalf("conditional delete of a spot a pause refers to: %d %s", w.Code, w.Body.String())
	}
	beforeReturn := spotVersion(t, h, hall, spot)
	if body := back(p); !strings.Contains(body, `"relinked":true`) {
		t.Fatalf("Ist zurück did not put A back: %s", body)
	}
	if got := spotOf(vidA); got == nil || *got != spot {
		t.Fatalf("A stands on %v, want %d", got, spot)
	}
	// Die Rückkehr ändert, was auf dem Platz steht: sein Stand rückt weiter.
	if spotVersion(t, h, hall, spot) == beforeReturn {
		t.Fatal("the return from the pause left the spot's version unchanged")
	}
	seen = "?expect_version=" + url.QueryEscape(spotVersion(t, h, hall, spot))

	// A ist kurz weg und wird über den bisherigen Planer wieder auf denselben Platz
	// gesetzt: Stand und Gefährt stimmen, das Undo nimmt den Platz trotzdem nicht weg.
	p = release(vidA)
	assign(spot, vidA)
	if w := del(seen + "&vehicle_id=" + a); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) || !exists(spot) {
		t.Fatalf("undo of a placement a pause refers to: %d %s", w.Code, w.Body.String())
	}
	if got := spotOf(vidA); got == nil || *got != spot {
		t.Fatalf("refused delete freed the vehicle: spot %v", got)
	}
	// Auch die eigene Ruhezeit hält den Platz fest, wenn das Gefährt selbst umzieht:
	// verlässt es den neuen Platz vor „Ist zurück“, kommt es auf den alten zurück.
	if moved = move(spot, a, 10); !exists(spot) {
		t.Fatal("the move deleted the spot the moving vehicle's own pause returns to")
	}
	if got := spotOf(vidA); got == nil || *got != moved {
		t.Fatalf("A stands on %v after its move, want %d", got, moved)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vidA); err != nil {
		t.Fatal(err)
	}
	if body := back(p); !strings.Contains(body, `"relinked":true`) {
		t.Fatalf("Ist zurück did not put A back on its own spot: %s", body)
	}
	if got := spotOf(vidA); got == nil || *got != spot {
		t.Fatalf("A stands on %v after its return, want %d", got, spot)
	}

	// Ein Platz ohne eigene Maße zeigte den Umriss des Gefährts, das wegzieht. Er
	// bleibt für die Ruhezeit stehen, gilt aber als geändert: eine Prüfung von
	// vorher übernimmt nicht mehr.
	bare := testSpot(t, h, hall, "R0", `{"x":20,"y":1}`)
	assign(bare, vidB)
	p = release(vidB)
	assign(bare, vidB)
	hallID := strconv.FormatInt(hall, 10)
	w := callJSONRaw(h, h.SaveHallDraft, http.MethodPut, "/api/halls/x/draft", hallID, `{"geometry":{"Wm":20},"base_rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft: %d %s", w.Code, w.Body.String())
	}
	at := savedAt(t, w)
	seenSpots := func() string {
		return `[{"id":` + strconv.FormatInt(spot, 10) + `,"version":"` + spotVersion(t, h, hall, spot) + `"},` +
			`{"id":` + strconv.FormatInt(bare, 10) + `,"version":"` + spotVersion(t, h, hall, bare) + `"}]`
	}
	apply := func(spots string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", hallID,
			`{"geometry":{"Wm":30},"rev":0,"seen_at":"`+at+`","spots_seen":`+spots+`}`)
	}
	reviewed, bareSeen := seenSpots(), spotVersion(t, h, hall, bare)
	move(bare, b, 20)
	if !exists(bare) {
		t.Fatal("the move deleted the spot without dimensions a pause returns to")
	}
	if now := spotVersion(t, h, hall, bare); now == bareSeen {
		t.Fatalf("the kept spot lost its vehicle and kept its version %s", now)
	}
	if w := apply(reviewed); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"spots_changed"`) {
		t.Fatalf("apply reviewed before the vehicle left the kept spot: %d %s, want 409 spots_changed", w.Code, w.Body.String())
	}
	if w := apply(seenSpots()); w.Code != http.StatusOK {
		t.Fatalf("apply with the spots as they are: %d %s", w.Code, w.Body.String())
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, vidB); err != nil {
		t.Fatal(err)
	}
	back(p)

	// Ohne laufende Ruhezeit löscht das bedingte Löschen wie bisher, und das
	// unbedingte fragt nicht nach ihr.
	spot = testSpot(t, h, hall, "R2", `{"x":1,"y":10,"w":5,"h":2,"rot":0}`)
	assign(spot, vidB)
	p = release(vidB)
	back(p)
	if w := del("?vehicle_id=" + b); w.Code != http.StatusOK || exists(spot) {
		t.Fatalf("conditional delete after the pause ended: %d %s", w.Code, w.Body.String())
	}
	spot = testSpot(t, h, hall, "R3", `{"x":1,"y":20,"w":5,"h":2,"rot":0}`)
	assign(spot, vidB)
	release(vidB)
	if w := del(""); w.Code != http.StatusOK || exists(spot) {
		t.Fatalf("delete without preconditions: %d %s", w.Code, w.Body.String())
	}
}
