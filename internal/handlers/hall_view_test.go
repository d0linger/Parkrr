package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

// Umbenennen fasst den Grundriss nicht an: der alte Weg schickte die Geometrie mit
// und überschrieb damit, was eine andere Sitzung inzwischen gespeichert hatte.
func TestRenameHallKeepsGeometry(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Alt", `{"floor":[[0,0],[10,0],[10,8],[0,8]],"park":50}`)
	other := testHall(t, h, garage, "Belegt", `{}`)
	rename := func(id int64, body string) int {
		return callJSONRaw(h, h.RenameHall, http.MethodPut, "/api/halls/x/name", strconv.FormatInt(id, 10), body).Code
	}
	if c := rename(hall, `{"name":"  Neu  "}`); c != http.StatusOK {
		t.Fatalf("rename: %d", c)
	}
	var name string
	var floorLen int
	if err := h.Pool.QueryRow(ctx, `SELECT name, jsonb_array_length(geometry->'floor') FROM halls WHERE id=$1`, hall).Scan(&name, &floorLen); err != nil {
		t.Fatal(err)
	}
	if name != "Neu" || floorLen != 4 {
		t.Fatalf("name %q, floor %d; want Neu and an untouched floor", name, floorLen)
	}
	var audits int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE entity='hall' AND entity_id=$1 AND summary='renamed hall Neu'`, hall).Scan(&audits)
	if audits != 1 {
		t.Fatalf("audit rows: %d, want 1", audits)
	}
	for body, want := range map[string]int{`{"name":" "}`: http.StatusBadRequest, `{"name":"Belegt"}`: http.StatusConflict} {
		if c := rename(hall, body); c != want {
			t.Errorf("rename %s: %d, want %d", body, c, want)
		}
	}
	if c := rename(other+100000, `{"name":"x"}`); c != http.StatusNotFound {
		t.Errorf("unknown hall: %d, want 404", c)
	}
}

func hallRev(t *testing.T, h *Handler, hall int64) int {
	t.Helper()
	var rev int
	if err := h.Pool.QueryRow(context.Background(), `SELECT rev FROM halls WHERE id=$1`, hall).Scan(&rev); err != nil {
		t.Fatal(err)
	}
	return rev
}

// Der Grundriss trägt einen Zähler. Wer mit einem alten Stand speichert, bekommt 409
// statt den Stand der anderen Sitzung zu ersetzen; ohne Zähler (altes Skript in einem
// offenen Tab) wird wie bisher gespeichert.
func TestUpdateHallChecksRevision(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Rev", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	put := func(body string) int {
		return callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id, body).Code
	}
	if c := put(`{"name":"Rev","geometry":{"Wm":11},"rev":0}`); c != http.StatusOK {
		t.Fatalf("first save: %d", c)
	}
	if got := hallRev(t, h, hall); got != 1 {
		t.Fatalf("rev after save: %d, want 1", got)
	}
	if c := put(`{"name":"Rev","geometry":{"Wm":12},"rev":0}`); c != http.StatusConflict {
		t.Fatalf("stale save: %d, want 409", c)
	}
	var wm int
	_ = h.Pool.QueryRow(context.Background(), `SELECT (geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&wm)
	if wm != 11 {
		t.Fatalf("stale save changed the layout: Wm %d", wm)
	}
	if c := put(`{"name":"Rev","geometry":{"Wm":13}}`); c != http.StatusOK {
		t.Fatalf("save without rev: %d", c)
	}
	if got := hallRev(t, h, hall); got != 2 {
		t.Fatalf("rev: %d, want 2", got)
	}
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", strconv.FormatInt(hall+100000, 10), `{"name":"x","geometry":{},"rev":0}`).Code; c != http.StatusNotFound {
		t.Fatalf("unknown hall: %d, want 404", c)
	}
}

// Einstellen legt Stellplatz und Zuordnung in einem Schritt an; Umsetzen in eine andere
// Halle schließt den Aufenthalt in der alten und beginnt einen in der neuen.
func TestPlaceAndMoveVehicle(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hallA := testHall(t, h, garage, "A", `{}`)
	hallB := testHall(t, h, garage, "B", `{}`)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(hall, vehicle int64) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hall, 10),
			`{"vehicle_id":`+strconv.FormatInt(vehicle, 10)+`,"geometry":{"x":1,"y":2,"w":2.5,"h":7,"rot":0}}`)
	}
	w := place(hallA, vid)
	if w.Code != http.StatusCreated {
		t.Fatalf("place: %d %s", w.Code, w.Body.String())
	}
	var res struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	var spot, hall int64
	if err := h.Pool.QueryRow(ctx, `SELECT s.id, s.hall_id FROM vehicles v JOIN spots s ON s.id=v.spot_id WHERE v.id=$1`, vid).Scan(&spot, &hall); err != nil {
		t.Fatal(err)
	}
	if spot != res.ID || hall != hallA {
		t.Fatalf("vehicle stands on spot %d in hall %d, want %d in %d", spot, hall, res.ID, hallA)
	}
	if c := place(hallB, vid).Code; c != http.StatusConflict {
		t.Fatalf("second placement: %d, want 409", c)
	}
	if c := place(hallA, vid+1000000).Code; c != http.StatusNotFound {
		t.Fatalf("unknown vehicle: %d, want 404", c)
	}

	move := func(spot int64, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10), body)
	}
	if c := move(spot, `{"geometry":{"x":5,"y":2,"w":2.5,"h":7,"rot":90}}`).Code; c != http.StatusOK {
		t.Fatalf("move within hall: %d", c)
	}
	var x float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 5 {
		t.Fatalf("x after move: %v", x)
	}
	w = move(spot, `{"hall_id":`+strconv.FormatInt(hallB, 10)+`,"geometry":{"x":3,"y":3,"w":2.5,"h":7,"rot":0}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("move to other hall: %d %s", w.Code, w.Body.String())
	}
	var spot2, hall2 int64
	if err := h.Pool.QueryRow(ctx, `SELECT s.id, s.hall_id FROM vehicles v JOIN spots s ON s.id=v.spot_id WHERE v.id=$1`, vid).Scan(&spot2, &hall2); err != nil {
		t.Fatal(err)
	}
	if hall2 != hallB || spot2 == spot {
		t.Fatalf("after move: spot %d hall %d", spot2, hall2)
	}
	var left int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&left)
	if left != 0 {
		t.Fatal("the old spot is still there")
	}
	var stays, open int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE ended_at IS NULL) FROM spot_occupancy_history WHERE vehicle_id=$1`, vid).Scan(&stays, &open)
	if stays != 2 || open != 1 {
		t.Fatalf("occupancy history: %d stays, %d open; want 2 and 1", stays, open)
	}
	if c := move(spot, `{"geometry":{"x":1}}`).Code; c != http.StatusNotFound {
		t.Fatalf("move of a removed spot: %d, want 404", c)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL, archived=true WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if c := place(hallA, vid).Code; c != http.StatusConflict {
		t.Fatalf("archived vehicle: %d, want 409", c)
	}
}

// Der Entwurf berührt den gültigen Grundriss nicht; erst Übernehmen ersetzt ihn, und nur
// wenn der Grundriss seit dem Laden gleich geblieben ist.
func TestHallDraftLifecycle(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Entwurf", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	call := func(hf http.HandlerFunc, method, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, hf, method, "/api/halls/x/draft", id, body)
	}
	if w := call(h.GetHallDraft, http.MethodGet, ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"geometry":null`) {
		t.Fatalf("no draft yet: %d %s", w.Code, w.Body.String())
	}
	if c := call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":20},"base_rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("save draft: %d", c)
	}
	if c := call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":21},"base_rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("autosave: %d", c)
	}
	var live, draft int
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, (draft_geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&live, &draft)
	if live != 10 || draft != 21 {
		t.Fatalf("live %d draft %d, want 10 and 21", live, draft)
	}
	var starts int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE entity='hall' AND entity_id=$1 AND summary='started layout draft'`, hall).Scan(&starts)
	if starts != 1 {
		t.Fatalf("draft start audited %d times, want once", starts)
	}
	w := call(h.GetHallDraft, http.MethodGet, "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"Wm":21`) {
		t.Fatalf("get draft: %d %s", w.Code, w.Body.String())
	}
	// Ein fremder Halter: ohne "take" bleibt sein Entwurf stehen.
	if _, err := h.Pool.Exec(ctx, `UPDATE halls SET draft_by=987654, draft_by_name='anna' WHERE id=$1`, hall); err != nil {
		t.Fatal(err)
	}
	w = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":30},"base_rev":0}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "anna") {
		t.Fatalf("foreign draft: %d %s", w.Code, w.Body.String())
	}
	if c := call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":30},"base_rev":0,"take":true}`).Code; c != http.StatusOK {
		t.Fatalf("takeover: %d", c)
	}
	// Der Grundriss ändert sich inzwischen: Übernehmen mit altem Stand scheitert.
	if _, err := h.Pool.Exec(ctx, `UPDATE halls SET rev=rev+1 WHERE id=$1`, hall); err != nil {
		t.Fatal(err)
	}
	w = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":31},"rev":0}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("stale apply: %d", w.Code)
	}
	w = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":31},"rev":1}`)
	if w.Code != http.StatusOK {
		t.Fatalf("apply: %d %s", w.Code, w.Body.String())
	}
	var hasDraft bool
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, draft_geometry IS NOT NULL FROM halls WHERE id=$1`, hall).Scan(&live, &hasDraft)
	if live != 31 || hasDraft || hallRev(t, h, hall) != 2 {
		t.Fatalf("after apply: live %d, draft %v, rev %d", live, hasDraft, hallRev(t, h, hall))
	}
	if c := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{},"rev":2}`).Code; c != http.StatusBadRequest {
		t.Fatalf("empty layout: %d, want 400", c)
	}
	_ = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":40},"base_rev":2}`)
	if c := call(h.DiscardHallDraft, http.MethodDelete, "").Code; c != http.StatusOK {
		t.Fatalf("discard: %d", c)
	}
	if w := call(h.GetHallDraft, http.MethodGet, ""); !strings.Contains(w.Body.String(), `"geometry":null`) {
		t.Fatalf("draft after discard: %s", w.Body.String())
	}
	// Der Plan nennt den Halter eines Entwurfs und die Revision.
	_ = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":41},"base_rev":2}`)
	w = callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", id, "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":2`) || !strings.Contains(w.Body.String(), `"base_rev":2`) {
		t.Fatalf("plan: %d %s", w.Code, w.Body.String())
	}
}
