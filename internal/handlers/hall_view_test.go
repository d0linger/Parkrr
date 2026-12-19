package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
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
	// Umbenennen erhöht den Zähler nicht. Ein Grundriss-Speichern mit dem alten Namen
	// darf die Umbenennung deshalb nicht zurückdrehen; es braucht auch keinen Namen.
	if c := callJSONRaw(h, h.RenameHall, http.MethodPut, "/api/halls/x/name", id, `{"name":"Umbenannt"}`).Code; c != http.StatusOK {
		t.Fatalf("rename: %d", c)
	}
	for _, body := range []string{`{"name":"Rev","geometry":{"Wm":14},"rev":2}`, `{"geometry":{"Wm":15},"rev":3}`} {
		if c := put(body); c != http.StatusOK {
			t.Fatalf("layout save %s: %d", body, c)
		}
	}
	var name string
	_ = h.Pool.QueryRow(context.Background(), `SELECT name, (geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&name, &wm)
	if name != "Umbenannt" || wm != 15 {
		t.Fatalf("after layout saves: name %q, Wm %d; want Umbenannt and 15", name, wm)
	}
	// Ohne Zähler (altes Skript) schreibt die Anfrage den Namen wie bisher.
	if c := put(`{"name":"Alt","geometry":{"Wm":16}}`); c != http.StatusOK {
		t.Fatalf("save without rev: %d", c)
	}
	_ = h.Pool.QueryRow(context.Background(), `SELECT name FROM halls WHERE id=$1`, hall).Scan(&name)
	if name != "Alt" {
		t.Fatalf("save without rev: name %q, want Alt", name)
	}
	if c := put(`{"geometry":{"Wm":17}}`); c != http.StatusBadRequest {
		t.Fatalf("save without rev and name: %d, want 400", c)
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
		ID      int64  `json:"id"`
		Version string `json:"version"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	var spot, hall int64
	if err := h.Pool.QueryRow(ctx, `SELECT s.id, s.hall_id FROM vehicles v JOIN spots s ON s.id=v.spot_id WHERE v.id=$1`, vid).Scan(&spot, &hall); err != nil {
		t.Fatal(err)
	}
	if spot != res.ID || hall != hallA {
		t.Fatalf("vehicle stands on spot %d in hall %d, want %d in %d", spot, hall, res.ID, hallA)
	}
	// Die Antwort nennt den Stand des neuen Platzes so, wie ihn der Plan liefert:
	// das Undo des Platzierens braucht dafür kein Neuladen.
	var plan struct {
		Spots []struct {
			ID        int64  `json:"id"`
			UpdatedAt string `json:"updated_at"`
		} `json:"spots"`
	}
	_ = json.Unmarshal(callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", strconv.FormatInt(hallA, 10), "").Body.Bytes(), &plan)
	if res.Version == "" || len(plan.Spots) != 1 || plan.Spots[0].ID != spot || plan.Spots[0].UpdatedAt != res.Version {
		t.Fatalf("placement version %q, plan %+v", res.Version, plan.Spots)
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
	w := call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":20},"base_rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft: %d", w.Code)
	}
	first := savedAt(t, w)
	w = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":21},"base_rev":0,"seen_at":"`+first+`"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("autosave: %d %s", w.Code, w.Body.String())
	}
	// Ein zweiter Tab desselben Benutzers kennt noch den ersten Stand oder gar keinen:
	// er überschreibt den neueren nicht, verwirft ihn nicht und veröffentlicht nichts.
	for _, stale := range []string{`,"seen_at":"` + first + `"`, ``, `,"seen_at":null`} {
		sw := call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":99},"base_rev":0`+stale+`}`)
		if sw.Code != http.StatusConflict || !strings.Contains(sw.Body.String(), `"code":"draft_changed"`) || !strings.Contains(sw.Body.String(), `"at":"`+savedAt(t, w)+`"`) {
			t.Fatalf("save from a stale tab (%s): %d %s", stale, sw.Code, sw.Body.String())
		}
		sw = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":99},"rev":0`+stale+`}`)
		if sw.Code != http.StatusConflict || !strings.Contains(sw.Body.String(), `"code":"draft_changed"`) {
			t.Fatalf("apply from a stale tab (%s): %d %s", stale, sw.Code, sw.Body.String())
		}
	}
	for _, q := range []string{"", "?seen_at=" + url.QueryEscape(first)} {
		sw := callJSONRaw(h, h.DiscardHallDraft, http.MethodDelete, "/api/halls/x/draft"+q, id, "")
		if sw.Code != http.StatusConflict || !strings.Contains(sw.Body.String(), `"code":"draft_changed"`) {
			t.Fatalf("discard from a stale tab (%s): %d %s", q, sw.Code, sw.Body.String())
		}
	}
	if c := callJSONRaw(h, h.DiscardHallDraft, http.MethodDelete, "/api/halls/x/draft?seen_at=gestern", id, "").Code; c != http.StatusBadRequest {
		t.Fatalf("discard with an unreadable seen_at: %d, want 400", c)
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
	w = call(h.GetHallDraft, http.MethodGet, "")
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
	if !strings.Contains(w.Body.String(), `"code":"draft_foreign"`) || !strings.Contains(w.Body.String(), `"at":"`) {
		t.Fatalf("foreign draft answer lacks code or at: %s", w.Body.String())
	}
	seen := draftAt(t, h, id)
	// Übernehmen gilt für den Entwurf, der gezeigt wurde: ohne dessen Zeitpunkt oder
	// mit einem älteren bleibt der Entwurf stehen.
	for _, body := range []string{
		`{"geometry":{"Wm":30},"base_rev":0,"take":true}`,
		`{"geometry":{"Wm":30},"base_rev":0,"take":true,"seen_at":"2001-01-01T00:00:00Z"}`,
	} {
		w = call(h.SaveHallDraft, http.MethodPut, body)
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"draft_changed"`) || !strings.Contains(w.Body.String(), "anna") {
			t.Fatalf("stale takeover %s: %d %s", body, w.Code, w.Body.String())
		}
	}
	_ = h.Pool.QueryRow(ctx, `SELECT (draft_geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&draft)
	if draft != 21 {
		t.Fatalf("a refused takeover changed the draft: Wm %d", draft)
	}
	// Vor dem Übernehmen oder Verwerfen gehört der Entwurf noch anna: beides bleibt aus.
	w = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":31},"rev":0}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"draft_foreign"`) {
		t.Fatalf("apply over a foreign draft: %d %s", w.Code, w.Body.String())
	}
	w = call(h.DiscardHallDraft, http.MethodDelete, "")
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"draft_foreign"`) || !strings.Contains(w.Body.String(), "anna") {
		t.Fatalf("discard of a foreign draft: %d %s", w.Code, w.Body.String())
	}
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, (draft_geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&live, &draft)
	if live != 10 || draft != 21 || hallRev(t, h, hall) != 0 {
		t.Fatalf("foreign draft touched: live %d draft %d rev %d", live, draft, hallRev(t, h, hall))
	}
	w = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":30},"base_rev":0,"take":true,"seen_at":"`+seen+`"}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"at":"`) {
		t.Fatalf("takeover: %d %s", w.Code, w.Body.String())
	}
	if got := draftAt(t, h, id); got == seen || !strings.Contains(w.Body.String(), `"at":"`+got+`"`) {
		t.Fatalf("takeover answered %s, draft now at %s (before %s)", w.Body.String(), got, seen)
	}
	taken := savedAt(t, w)
	// Der Grundriss ändert sich inzwischen: Übernehmen mit altem Stand scheitert.
	if _, err := h.Pool.Exec(ctx, `UPDATE halls SET rev=rev+1 WHERE id=$1`, hall); err != nil {
		t.Fatal(err)
	}
	w = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":31},"rev":0,"seen_at":"`+taken+`"}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"rev":1`) {
		t.Fatalf("stale apply: %d %s", w.Code, w.Body.String())
	}
	w = callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":31},"rev":1,"seen_at":"`+taken+`"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("apply: %d %s", w.Code, w.Body.String())
	}
	var hasDraft bool
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, draft_geometry IS NOT NULL FROM halls WHERE id=$1`, hall).Scan(&live, &hasDraft)
	if live != 31 || hasDraft || hallRev(t, h, hall) != 2 {
		t.Fatalf("after apply: live %d, draft %v, rev %d", live, hasDraft, hallRev(t, h, hall))
	}
	for _, body := range []string{`{"geometry":{},"rev":2}`, `{"geometry":{ },"rev":2}`, "{\"geometry\":{\n\t},\"rev\":2}", `{"geometry":[1],"rev":2}`, `{"rev":2}`} {
		if c := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, body).Code; c != http.StatusBadRequest {
			t.Fatalf("empty layout %s: %d, want 400", body, c)
		}
	}
	if hallRev(t, h, hall) != 2 {
		t.Fatalf("an empty layout was published: rev %d", hallRev(t, h, hall))
	}
	// Der Entwurf ist veröffentlicht und damit weg: ein Tab, der ihn noch kennt,
	// erfährt das (at null), statt ihn neu anzulegen. Das gilt auch für ein
	// Übernehmen, das für diesen Entwurf bestätigt wurde.
	for _, body := range []string{
		`{"geometry":{"Wm":50},"base_rev":2,"seen_at":"` + taken + `"}`,
		`{"geometry":{"Wm":50},"base_rev":2,"take":true,"seen_at":"` + taken + `"}`,
	} {
		w = call(h.SaveHallDraft, http.MethodPut, body)
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"draft_changed"`) || !strings.Contains(w.Body.String(), `"at":null`) {
			t.Fatalf("save over a draft that is gone %s: %d %s", body, w.Code, w.Body.String())
		}
	}
	if _ = h.Pool.QueryRow(ctx, `SELECT draft_geometry IS NOT NULL FROM halls WHERE id=$1`, hall).Scan(&hasDraft); hasDraft {
		t.Fatal("a draft that was gone was created again")
	}
	w = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":40},"base_rev":2}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft before discard: %d", w.Code)
	}
	if c := callJSONRaw(h, h.DiscardHallDraft, http.MethodDelete, "/api/halls/x/draft?seen_at="+url.QueryEscape(savedAt(t, w)), id, "").Code; c != http.StatusOK {
		t.Fatalf("discard: %d", c)
	}
	// Ohne Entwurf und ohne bekannten Stand ist Verwerfen kein Fehler.
	if c := call(h.DiscardHallDraft, http.MethodDelete, "").Code; c != http.StatusOK {
		t.Fatalf("discard without a draft: %d", c)
	}
	var discards int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE entity='hall' AND entity_id=$1 AND summary='discarded layout draft'`, hall).Scan(&discards)
	if discards != 1 {
		t.Fatalf("discard audited %d times, want once", discards)
	}
	if w := call(h.GetHallDraft, http.MethodGet, ""); !strings.Contains(w.Body.String(), `"geometry":null`) {
		t.Fatalf("draft after discard: %s", w.Body.String())
	}
	// Der Plan nennt Bearbeitern den Halter eines Entwurfs und die Revision; anderen
	// Rollen nur den Plan.
	_ = call(h.SaveHallDraft, http.MethodPut, `{"geometry":{"Wm":41},"base_rev":2}`)
	planAs := func(u *models.User) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/api/halls/x/plan", nil)
		r.SetPathValue("id", id)
		r = r.WithContext(auth.ContextWithUser(r.Context(), u))
		rec := httptest.NewRecorder()
		h.GetHallPlan(rec, r)
		return rec
	}
	for _, u := range []*models.User{{ID: 1, Role: models.RoleEditor}, {ID: 2, IsAdmin: true}} {
		w = planAs(u)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":2`) || !strings.Contains(w.Body.String(), `"base_rev":2`) {
			t.Fatalf("plan for %+v: %d %s", u, w.Code, w.Body.String())
		}
	}
	w = planAs(&models.User{ID: 3, Role: models.RoleHall})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":2`) || strings.Contains(w.Body.String(), `"base_rev"`) || strings.Contains(w.Body.String(), `"draft"`) {
		t.Fatalf("plan for the hall role names the draft: %d %s", w.Code, w.Body.String())
	}
}

// savedAt is the "at" a draft save answered with.
func savedAt(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var res struct {
		At string `json:"at"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || res.At == "" {
		t.Fatalf("save answered without at: %s", w.Body.String())
	}
	return res.At
}

func draftAt(t *testing.T, h *Handler, id string) string {
	t.Helper()
	w := callJSONRaw(h, h.GetHallDraft, http.MethodGet, "/api/halls/x/draft", id, "")
	var res struct {
		Draft struct {
			At string `json:"at"`
		} `json:"draft"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || res.Draft.At == "" {
		t.Fatalf("draft.at missing: %s", w.Body.String())
	}
	return res.Draft.At
}

// Die nutzbare Fläche (geometry.park) trägt der bisherige Planer ein, ohne den Zähler
// zu erhöhen. Übernehmen schreibt sie nicht aus dem älteren Stand des Editors zurück.
func TestApplyHallDraftKeepsParkArea(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Fläche", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	if c := callJSONRaw(h, h.SetHallParkArea, http.MethodPut, "/api/halls/x/park-area", id, `{"park_m2":80}`).Code; c != http.StatusOK {
		t.Fatalf("park area: %d", c)
	}
	// Der Editor hat vor der Flächenmeldung geladen: sein Stand kennt park nicht.
	if w := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":12},"rev":0}`); w.Code != http.StatusOK {
		t.Fatalf("apply: %d %s", w.Code, w.Body.String())
	}
	var wm int
	var park *float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, (geometry->>'park')::float8 FROM halls WHERE id=$1`, hall).Scan(&wm, &park)
	if wm != 12 || park == nil || *park != 80 {
		t.Fatalf("after apply: Wm %d, park %v; want 12 and 80", wm, park)
	}
	// Ein älterer Wert im Stand des Editors ersetzt den gespeicherten ebenso wenig.
	if w := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":13,"park":5},"rev":1}`); w.Code != http.StatusOK {
		t.Fatalf("second apply: %d %s", w.Code, w.Body.String())
	}
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, (geometry->>'park')::float8 FROM halls WHERE id=$1`, hall).Scan(&wm, &park)
	if wm != 13 || park == nil || *park != 80 {
		t.Fatalf("after second apply: Wm %d, park %v; want 13 and 80", wm, park)
	}
}

// Zwei Bediener mit demselben Plan: der zweite, der dieselbe Fläche belegen will,
// bekommt 409 "occupied". Bündig nebeneinander geht, ein Platz ohne Gefährt zählt mit.
func TestPlacementChecksOccupiedSpace(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Belegt", `{}`)
	other := testHall(t, h, garage, "Nebenan", `{}`)
	_, v1, _ := seasonFixture(t, h, "")
	_, v2, _ := seasonFixture(t, h, "")
	_, v3, _ := seasonFixture(t, h, "")
	place := func(hall, vehicle int64, geom string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hall, 10),
			`{"vehicle_id":`+strconv.FormatInt(vehicle, 10)+`,"geometry":`+geom+`}`)
	}
	move := func(spot int64, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10), body)
	}
	spotOf := func(w *httptest.ResponseRecorder) int64 {
		t.Helper()
		var res struct {
			ID int64 `json:"id"`
		}
		if w.Code >= 300 || json.Unmarshal(w.Body.Bytes(), &res) != nil || res.ID == 0 {
			t.Fatalf("no spot: %d %s", w.Code, w.Body.String())
		}
		return res.ID
	}
	occupied := func(what string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"occupied"`) {
			t.Fatalf("%s: %d %s, want 409 occupied", what, w.Code, w.Body.String())
		}
	}
	s1 := spotOf(place(hall, v1, `{"x":1,"y":1,"w":5,"h":2,"rot":0}`))
	occupied("same space", place(hall, v2, `{"x":3,"y":2,"w":5,"h":2,"rot":0}`))
	var n int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE hall_id=$1`, hall).Scan(&n)
	if n != 1 {
		t.Fatalf("a refused placement left %d spots, want 1", n)
	}
	// Bündig daneben, und in einer anderen Halle an derselben Stelle.
	s2 := spotOf(place(hall, v2, `{"x":1,"y":3,"w":5,"h":2,"rot":0}`))
	s3 := spotOf(place(other, v3, `{"x":1,"y":1,"w":5,"h":2,"rot":0}`))
	// Umsetzen: auf den Nachbarn nicht, um sich selbst herum schon.
	occupied("move onto the neighbor", move(s2, `{"geometry":{"x":1,"y":2,"w":5,"h":2,"rot":0}}`))
	occupied("move turned into the neighbor", move(s2, `{"geometry":{"x":1,"y":4,"w":5,"h":2,"rot":90}}`))
	if w := move(s2, `{"geometry":{"x":1.5,"y":3.2,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("move over its own old position: %d %s", w.Code, w.Body.String())
	}
	occupied("move into the other hall", move(s3, `{"hall_id":`+strconv.FormatInt(hall, 10)+`,"geometry":{"x":2,"y":1,"w":5,"h":2,"rot":0}}`))
	var stillThere int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1 AND hall_id=$2`, s3, other).Scan(&stillThere)
	if stillThere != 1 {
		t.Fatal("a refused move into another hall removed the spot")
	}
	// Ein Platz ohne Gefährt steht im Plan und zählt mit, auch ohne eigene Maße.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE id=$1`, v1); err != nil {
		t.Fatal(err)
	}
	occupied("space of an empty spot", place(hall, v1, `{"x":2,"y":1,"w":5,"h":2,"rot":0}`))
	_ = s1
	if c := move(s3, `{"hall_id":`+strconv.FormatInt(hall+1000000, 10)+`,"geometry":{"x":20,"y":20,"w":5,"h":2,"rot":0}}`).Code; c != http.StatusNotFound {
		t.Fatalf("move into an unknown hall: %d, want 404", c)
	}
	if c := place(hall+1000000, v1, `{"x":20,"y":20,"w":5,"h":2,"rot":0}`).Code; c != http.StatusNotFound {
		t.Fatalf("placement in an unknown hall: %d, want 404", c)
	}
}

// Rückgängig eines Umsetzens nennt die Lage, die das Umsetzen geschrieben hat. Hat
// inzwischen jemand anders umgesetzt, bleibt dessen Lage stehen. Das Protokoll nennt
// bei einem Umsetzen in der Halle die Lage vorher und nachher.
func TestMoveSpotExpectAndAudit(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Zurück", `{}`)
	_, vid, _ := seasonFixture(t, h, "")
	w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hall, 10),
		`{"vehicle_id":`+strconv.FormatInt(vid, 10)+`,"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0}}`)
	var res struct {
		ID int64 `json:"id"`
	}
	if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &res) != nil {
		t.Fatalf("place: %d %s", w.Code, w.Body.String())
	}
	move := func(body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(res.ID, 10), body)
	}
	// A setzt nach B um, ein anderer nach C.
	if c := move(`{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":90}}`).Code; c != http.StatusOK {
		t.Fatalf("move to B: %d", c)
	}
	var changes string
	_ = h.Pool.QueryRow(ctx, `SELECT changes::text FROM audit_log WHERE entity='spot' AND entity_id=$1 AND action='update' ORDER BY id DESC LIMIT 1`, res.ID).Scan(&changes)
	for _, want := range []string{`"geometry"`, "x 1 · y 1 · 5 × 2 m · 0°", "x 10 · y 1 · 5 × 2 m · 90°"} {
		if !strings.Contains(changes, want) {
			t.Fatalf("audit of a move within the hall lacks %q: %s", want, changes)
		}
	}
	if c := move(`{"geometry":{"x":20,"y":1,"w":5,"h":2,"rot":0}}`).Code; c != http.StatusOK {
		t.Fatalf("move to C: %d", c)
	}
	w = move(`{"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0},"expect":{"x":10,"y":1,"w":5,"h":2,"rot":90}}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) {
		t.Fatalf("undo of a superseded move: %d %s, want 409 changed", w.Code, w.Body.String())
	}
	var x float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, res.ID).Scan(&x)
	if x != 20 {
		t.Fatalf("refused undo moved the spot: x %v, want 20", x)
	}
	if w := move(`{"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0},"expect":{"x":20,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("undo of the latest move: %d %s", w.Code, w.Body.String())
	}
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, res.ID).Scan(&x)
	if x != 1 {
		t.Fatalf("x after undo: %v, want 1", x)
	}
}

// Ein abgeholtes Gefährt bleibt bis zur Zahlung unarchiviert, steht aber nicht mehr
// in der Halle: es fehlt in der Liste der nicht platzierten und lässt sich nicht
// einstellen. Wieder eingelagert geht es erneut, obwohl sein alter Platz mit
// demselben Namen noch im Plan liegt.
func TestCollectedVehicleIsNotPlaceable(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Abgeholt", `{}`)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(geom string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hall, 10),
			`{"vehicle_id":`+strconv.FormatInt(vid, 10)+`,"geometry":`+geom+`}`)
	}
	listed := func() *unassignedVehicle {
		t.Helper()
		w := callJSONRaw(h, h.ListUnassignedVehicles, http.MethodGet, "/api/vehicles/unassigned", "", "")
		var out []unassignedVehicle
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("unassigned: %d %s", w.Code, w.Body.String())
		}
		for i := range out {
			if out[i].ID == vid {
				return &out[i]
			}
		}
		return nil
	}
	var plate string
	_ = h.Pool.QueryRow(ctx, `SELECT license_plate FROM vehicles WHERE id=$1`, vid).Scan(&plate)
	// Das Gefährt hat einen Namen: das Kennzeichen steht trotzdem in der Liste.
	if u := listed(); u == nil || plate == "" || u.Plate != plate || u.Label == plate {
		t.Fatalf("unplaced vehicle: %+v, want plate %q next to its label", u, plate)
	}
	first := place(`{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	if first.Code != http.StatusCreated {
		t.Fatalf("place: %d %s", first.Code, first.Body.String())
	}
	// Abholen gibt den Platz frei und lässt ihn im Plan.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET status='collected', spot_id=NULL WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if u := listed(); u != nil {
		t.Fatalf("a collected vehicle is offered for placing: %+v", u)
	}
	w := place(`{"x":10,"y":1,"w":5,"h":2,"rot":0}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"not_eligible"`) {
		t.Fatalf("collected vehicle: %d %s, want 409 not_eligible", w.Code, w.Body.String())
	}
	for _, status := range []string{"reserved", "stored"} {
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET status=$2, spot_id=NULL WHERE id=$1`, vid, status); err != nil {
			t.Fatal(err)
		}
		if u := listed(); u == nil {
			t.Fatalf("a %s vehicle is missing from the unplaced list", status)
		}
	}
	// Derselbe Name wie der freie alte Platz: der neue Platz bekommt einen eigenen.
	w = place(`{"x":10,"y":1,"w":5,"h":2,"rot":0}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("placing again next to the freed spot: %d %s", w.Code, w.Body.String())
	}
	var a, b struct {
		ID    int64  `json:"id"`
		Label string `json:"label"`
	}
	_ = json.Unmarshal(first.Body.Bytes(), &a)
	_ = json.Unmarshal(w.Body.Bytes(), &b)
	if a.Label == "" || b.Label != a.Label+" (2)" {
		t.Fatalf("labels %q and %q, want the second with a counter", a.Label, b.Label)
	}
	var spots int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE hall_id=$1`, hall).Scan(&spots)
	if spots != 2 {
		t.Fatalf("%d spots, want the freed one and the new one", spots)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL, archived=true WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	w = place(`{"x":20,"y":1,"w":5,"h":2,"rot":0}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"not_eligible"`) {
		t.Fatalf("archived vehicle: %d %s, want 409 not_eligible", w.Code, w.Body.String())
	}
}

// Die Prüfung läuft in der Schreibtransaktion unter der Hallensperre: von zwei
// gleichzeitigen Einstellungen auf dieselbe Fläche gelingt genau eine.
func TestConcurrentPlacementsOnSameSpace(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Gleichzeitig", `{}`)
	const n = 6
	vehicles := make([]int64, n)
	for i := range vehicles {
		_, vehicles[i], _ = seasonFixture(t, h, "")
	}
	codes := make(chan int, n)
	start := make(chan struct{})
	for _, vid := range vehicles {
		go func() {
			<-start
			codes <- callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hall, 10),
				`{"vehicle_id":`+strconv.FormatInt(vid, 10)+`,"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0}}`).Code
		}()
	}
	close(start)
	placed, refused := 0, 0
	for range vehicles {
		switch c := <-codes; c {
		case http.StatusCreated:
			placed++
		case http.StatusConflict:
			refused++
		default:
			t.Errorf("unexpected status %d", c)
		}
	}
	if placed != 1 || refused != n-1 {
		t.Fatalf("%d placed, %d refused; want 1 and %d", placed, refused, n-1)
	}
}

// Ein Gefährt, das schon steht, wird mit einem eigenen Code abgelehnt, damit die
// Hallenansicht den Grund nennen kann.
func TestPlaceVehicleAlreadyPlaced(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := strconv.FormatInt(testHall(t, h, garage, "Doppelt", `{}`), 10)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(x int) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall,
			`{"vehicle_id":`+strconv.FormatInt(vid, 10)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":5,"h":2,"rot":0}}`)
	}
	if w := place(1); w.Code != http.StatusCreated {
		t.Fatalf("place: %d %s", w.Code, w.Body.String())
	}
	if w := place(20); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"already_placed"`) {
		t.Fatalf("second placement of the same vehicle: %d %s, want 409 already_placed", w.Code, w.Body.String())
	}
}

// Rückgängig nennt die Version, die das eigene Umsetzen geschrieben hat. Steht der
// Platz nach einem fremden Hin und Zurück wieder auf denselben Koordinaten, ist es
// trotzdem ein anderer Stand: die Koordinaten allein würden das nicht merken.
func TestMoveSpotVersion(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Version", `{}`)
	other := testHall(t, h, garage, "Version 2", `{}`)
	spot := testSpot(t, h, hall, "V1", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	id := strconv.FormatInt(spot, 10)
	move := func(spotID, body string) (*httptest.ResponseRecorder, string) {
		w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", spotID, body)
		var res struct {
			Version string `json:"version"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &res)
		return w, res.Version
	}
	w, mine := move(id, `{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}`)
	if w.Code != http.StatusOK || mine == "" {
		t.Fatalf("move: %d %s, want a version", w.Code, w.Body.String())
	}
	// Die Version ist updated_at des Platzes, wie der Plan es liefert.
	plan := callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", strconv.FormatInt(hall, 10), "")
	if !strings.Contains(plan.Body.String(), `"updated_at":"`+mine+`"`) {
		t.Fatalf("plan does not carry the version %s: %s", mine, plan.Body.String())
	}
	// Ein anderer setzt weg und wieder zurück auf x=10, einmal über die
	// Hallenansicht, einmal über den bisherigen Planer.
	if w, _ := move(id, `{"geometry":{"x":20,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("foreign move: %d", w.Code)
	}
	if c := callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", id, `{"label":"V1","geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}`).Code; c != http.StatusOK {
		t.Fatalf("classic move back: %d", c)
	}
	undo := `{"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0},"expect_version":"`
	if w, _ := move(id, undo+mine+`"}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) {
		t.Fatalf("undo after a move away and back: %d %s, want 409 changed", w.Code, w.Body.String())
	}
	var x float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 10 {
		t.Fatalf("refused undo moved the spot: x %v, want 10", x)
	}
	// Auch das Anordnen im Batch schreibt einen neuen Stand.
	var current string
	_ = h.Pool.QueryRow(ctx, `SELECT to_json(updated_at)#>>'{}' FROM spots WHERE id=$1`, spot).Scan(&current)
	if c := callJSONRaw(h, h.BatchUpdateSpotGeometry, http.MethodPut, "/api/halls/x/spots/geometry", strconv.FormatInt(hall, 10),
		`{"spots":[{"id":`+id+`,"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}]}`).Code; c != http.StatusOK {
		t.Fatalf("batch: %d", c)
	}
	if w, _ := move(id, undo+current+`"}`); w.Code != http.StatusConflict {
		t.Fatalf("undo after a batch write: %d, want 409", w.Code)
	}
	// Mit der Version des letzten eigenen Umsetzens geht es, auch in eine andere Halle;
	// der neue Platz dort bringt seine eigene Version mit.
	w, mine = move(id, `{"geometry":{"x":30,"y":1,"w":5,"h":2,"rot":0}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("own move: %d", w.Code)
	}
	w, crossed := move(id, `{"hall_id":`+strconv.FormatInt(other, 10)+`,"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0},"expect_version":"`+mine+`"}`)
	var res struct {
		ID int64 `json:"id"`
	}
	if w.Code != http.StatusOK || crossed == "" || json.Unmarshal(w.Body.Bytes(), &res) != nil || res.ID == spot {
		t.Fatalf("move into another hall with the current version: %d %s", w.Code, w.Body.String())
	}
	if w, _ := move(strconv.FormatInt(res.ID, 10), `{"hall_id":`+strconv.FormatInt(hall, 10)+`,"geometry":{"x":30,"y":1,"w":5,"h":2,"rot":0},"expect_version":"`+crossed+`"}`); w.Code != http.StatusOK {
		t.Fatalf("undo of the move into another hall: %d %s", w.Code, w.Body.String())
	}
}

// Umsetzen sperrt erst die Halle, dann den Platz, wie das Löschen einer Halle
// (Halle, dann über die Kaskade ihre Plätze). Umgekehrt könnten sich beide
// gegenseitig blockieren, und eine Anfrage endete mit 500. Zwei Umsetzungen
// zwischen denselben zwei Hallen in Gegenrichtung sperren beide Hallen in
// derselben Reihenfolge.
func TestMoveSpotLockOrder(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	run := func(fns ...func() int) []int {
		codes := make([]int, len(fns))
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i, fn := range fns {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				codes[i] = fn()
			}()
		}
		close(start)
		wg.Wait()
		return codes
	}
	for i := 0; i < 25; i++ {
		n := strconv.Itoa(i)
		hall := testHall(t, h, garage, "Sperre "+n, `{}`)
		spot := testSpot(t, h, hall, "S", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
		codes := run(
			func() int {
				return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
					`{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}`).Code
			},
			func() int {
				return callJSONRaw(h, h.DeleteHall, http.MethodDelete, "/api/halls/x", strconv.FormatInt(hall, 10), "").Code
			})
		if (codes[0] != http.StatusOK && codes[0] != http.StatusNotFound) || codes[1] != http.StatusOK {
			t.Fatalf("round %d: move %d, delete %d; want 200 or 404 and 200", i, codes[0], codes[1])
		}
	}
	for i := 0; i < 25; i++ {
		n := strconv.Itoa(i)
		a := testHall(t, h, garage, "Hin "+n, `{}`)
		b := testHall(t, h, garage, "Her "+n, `{}`)
		inA := testSpot(t, h, a, "A", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
		inB := testSpot(t, h, b, "B", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
		cross := func(spot, to int64) func() int {
			return func() int {
				return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
					`{"hall_id":`+strconv.FormatInt(to, 10)+`,"geometry":{"x":20,"y":1,"w":5,"h":2,"rot":0}}`).Code
			}
		}
		if codes := run(cross(inA, b), cross(inB, a)); codes[0] != http.StatusOK || codes[1] != http.StatusOK {
			t.Fatalf("round %d: moves in opposite directions answered %d and %d, want 200 twice", i, codes[0], codes[1])
		}
	}
	// Ein Ziel, das es nicht gibt, und ein Platz, den es nicht gibt.
	hall := testHall(t, h, garage, "Sperre Rest", `{}`)
	spot := testSpot(t, h, hall, "S", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	if w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
		`{"hall_id":`+strconv.FormatInt(hall+1000000, 10)+`,"geometry":{"x":1,"y":1}}`); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "hall not found") {
		t.Fatalf("unknown target hall: %d %s", w.Code, w.Body.String())
	}
	if w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot+1000000, 10),
		`{"geometry":{"x":1,"y":1}}`); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "spot not found") {
		t.Fatalf("unknown spot: %d %s", w.Code, w.Body.String())
	}
}

// Der Abstand-Dialog schreibt nur seine zwei Einstellungen. Die nutzbare Fläche, die
// der bisherige Planer ohne neue Revision einträgt, und alles andere im Grundriss
// bleiben, wie sie gespeichert sind.
func TestUpdateHallSettings(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Abstand", `{"Wm":10,"settings":{"buffer":false,"bufferM":0.5,"allowBlocking":true}}`)
	id := strconv.FormatInt(hall, 10)
	put := func(hallID, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHallSettings, http.MethodPut, "/api/halls/x/settings", hallID, body)
	}
	// Nach dem Laden der Hallenansicht meldet der bisherige Planer die Fläche.
	if c := callJSONRaw(h, h.SetHallParkArea, http.MethodPut, "/api/halls/x/park-area", id, `{"park_m2":80}`).Code; c != http.StatusOK {
		t.Fatalf("park area: %d", c)
	}
	w := put(id, `{"settings":{"buffer":true,"bufferM":1.2,"allowBlocking":false,"fremd":1},"rev":0}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":1`) {
		t.Fatalf("save settings: %d %s", w.Code, w.Body.String())
	}
	var geom string
	_ = h.Pool.QueryRow(ctx, `SELECT geometry::text FROM halls WHERE id=$1`, hall).Scan(&geom)
	var got struct {
		Wm       float64
		Park     *float64
		Settings map[string]any
	}
	if err := json.Unmarshal([]byte(geom), &got); err != nil {
		t.Fatal(err)
	}
	if got.Wm != 10 || got.Park == nil || *got.Park != 80 {
		t.Fatalf("layout after the settings save: %s; want Wm 10 and park 80", geom)
	}
	if s := got.Settings; s["buffer"] != true || s["bufferM"] != 1.2 || s["allowBlocking"] != true || len(s) != 3 {
		t.Fatalf("settings: %v; want buffer true, bufferM 1.2, allowBlocking untouched, nothing else", s)
	}
	if hallRev(t, h, hall) != 1 {
		t.Fatalf("rev: %d, want 1", hallRev(t, h, hall))
	}
	var changes string
	_ = h.Pool.QueryRow(ctx, `SELECT changes::text FROM audit_log WHERE entity='hall' AND entity_id=$1 AND summary LIKE 'updated spacing%' ORDER BY id DESC LIMIT 1`, hall).Scan(&changes)
	if !strings.Contains(changes, `"buffer_m"`) || !strings.Contains(changes, "1.2") {
		t.Fatalf("audit of the settings save: %s", changes)
	}
	// Ein veralteter Stand wird wie beim Grundriss abgelehnt, mit der aktuellen Revision.
	if w := put(id, `{"settings":{"buffer":false},"rev":0}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"rev":1`) {
		t.Fatalf("stale settings save: %d %s", w.Code, w.Body.String())
	}
	// Nur ein Schlüssel: der andere bleibt.
	if w := put(id, `{"settings":{"buffer":false},"rev":1}`); w.Code != http.StatusOK {
		t.Fatalf("one key: %d %s", w.Code, w.Body.String())
	}
	var buffer bool
	var bufferM float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry#>>'{settings,buffer}')::bool, (geometry#>>'{settings,bufferM}')::float8 FROM halls WHERE id=$1`, hall).Scan(&buffer, &bufferM)
	if buffer || bufferM != 1.2 {
		t.Fatalf("after one key: buffer %v, bufferM %v; want false and 1.2", buffer, bufferM)
	}
	for _, body := range []string{`{"settings":{"buffer":true}}`, `{"settings":{},"rev":2}`, `{"rev":2}`,
		`{"settings":{"bufferM":9},"rev":2}`, `{"settings":{"bufferM":-1},"rev":2}`, `{"settings":{"buffer":"ja"},"rev":2}`} {
		if c := put(id, body).Code; c != http.StatusBadRequest {
			t.Fatalf("%s: %d, want 400", body, c)
		}
	}
	if hallRev(t, h, hall) != 2 {
		t.Fatalf("a refused request advanced rev: %d", hallRev(t, h, hall))
	}
	if c := put(strconv.FormatInt(hall+1000000, 10), `{"settings":{"buffer":true},"rev":0}`).Code; c != http.StatusNotFound {
		t.Fatalf("unknown hall: %d, want 404", c)
	}
	// Eine Halle ohne Einstellungen bekommt sie angelegt.
	bare := testHall(t, h, garage, "Abstand leer", `{}`)
	if w := put(strconv.FormatInt(bare, 10), `{"settings":{"buffer":true,"bufferM":0.3},"rev":0}`); w.Code != http.StatusOK {
		t.Fatalf("hall without settings: %d %s", w.Code, w.Body.String())
	}
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry#>>'{settings,buffer}')::bool, (geometry#>>'{settings,bufferM}')::float8 FROM halls WHERE id=$1`, bare).Scan(&buffer, &bufferM)
	if !buffer || bufferM != 0.3 {
		t.Fatalf("hall without settings: buffer %v, bufferM %v", buffer, bufferM)
	}
}

// Eine Umbenennung, die abgeschlossen wird, während ein Grundriss-Speichern auf die
// Zeile wartet, steht im Protokoll nicht als Änderung dieses Speicherns.
func TestLayoutSaveDoesNotAuditConcurrentRename(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	if h.Pool.Config().MaxConns < 3 {
		t.Skip("the rename, the layout save and the lock observer need three database connections")
	}
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Vorher", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE halls SET name='Nachher' WHERE id=$1`, hall); err != nil {
		t.Fatal(err)
	}
	var renamer int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&renamer); err != nil {
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() {
		done <- callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id, `{"name":"Vorher","geometry":{"Wm":11},"rev":0}`).Code
	}()
	// Erst wenn das Speichern seine Anweisung begonnen hat und auf die Zeile der
	// Umbenennung wartet, wird diese abgeschlossen. Eine zweite Verbindung sieht das
	// nach: Abwarten allein zeigte nur, dass die Anfrage noch nicht fertig ist, und
	// ein Speichern, das noch gar nicht begonnen hat, läse den neuen Namen sowieso.
	blocked := false
	for deadline := time.Now().Add(15 * time.Second); !blocked && time.Now().Before(deadline); {
		select {
		case c := <-done:
			t.Fatalf("layout save did not wait for the row: %d", c)
		case <-time.After(20 * time.Millisecond):
		}
		// Mit Frist: auch das Warten auf eine freie Verbindung zählt so gegen die Zeit.
		probeCtx, cancelProbe := context.WithTimeout(ctx, 5*time.Second)
		err := h.Pool.QueryRow(probeCtx,
			`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
			                WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock' AND query LIKE '%UPDATE halls SET%')`,
			renamer).Scan(&blocked)
		cancelProbe()
		if err != nil {
			t.Fatal(err)
		}
	}
	if !blocked {
		t.Fatal("the layout save never came to wait for the row lock of the rename")
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if c := <-done; c != http.StatusOK {
		t.Fatalf("layout save: %d", c)
	}
	var name, summary, changes string
	_ = h.Pool.QueryRow(ctx, `SELECT name FROM halls WHERE id=$1`, hall).Scan(&name)
	_ = h.Pool.QueryRow(ctx, `SELECT summary, changes::text FROM audit_log WHERE entity='hall' AND entity_id=$1 ORDER BY id DESC LIMIT 1`, hall).Scan(&summary, &changes)
	if name != "Nachher" || summary != "updated hall Nachher" {
		t.Fatalf("name %q, audit summary %q; want Nachher", name, summary)
	}
	if strings.Contains(changes, `"name"`) || strings.Contains(changes, "Vorher") {
		t.Fatalf("the layout save is credited with the rename: %s", changes)
	}
}

// Die Etiketten nennen den nummerierten Platz auch dann, wenn die Platzgeometrie
// keine Größe trägt: der Plan zeichnet sie mit den Maßen des Gefährts.
func TestVehicleLabelsUseFootprintFallback(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Etikett", `{"excl":[{"kind":"stell","name":"Q7","x":2,"y":1.5,"w":2,"h":1}]}`)
	_, vid, _ := seasonFixture(t, h, "")
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET length_m=4, width_m=2 WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	// Mitte bei 3/2 mit den Maßen 4 × 2 m; ohne sie gäbe es keine Mitte.
	spot := testSpot(t, h, hall, "intern-77", `{"x":1,"y":1}`)
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	for name, w := range map[string]*httptest.ResponseRecorder{
		"vehicle label": callJSONRaw(h, h.VehicleLabel, http.MethodGet, "/api/vehicles/x/label", strconv.FormatInt(vid, 10), ""),
		"hall sheet":    callJSONRaw(h, h.HallLabels, http.MethodGet, "/api/halls/x/labels", strconv.FormatInt(hall, 10), ""),
	} {
		if body := w.Body.String(); w.Code != http.StatusOK || !strings.Contains(body, "Platz Q7") || strings.Contains(body, "intern-77") {
			t.Errorf("%s: %d, names the place Q7: %v, names the internal label: %v", name, w.Code, strings.Contains(body, "Platz Q7"), strings.Contains(body, "intern-77"))
		}
	}
	// Steht die Mitte außerhalb jedes Platzes, bleibt es beim internen Namen.
	if _, err := h.Pool.Exec(ctx, `UPDATE spots SET geometry='{"x":20,"y":1}' WHERE id=$1`, spot); err != nil {
		t.Fatal(err)
	}
	if body := callJSONRaw(h, h.VehicleLabel, http.MethodGet, "/api/vehicles/x/label", strconv.FormatInt(vid, 10), "").Body.String(); !strings.Contains(body, "intern-77") {
		t.Error("outside every place the label must keep the internal spot label")
	}
}

// Umsetzen prüft, was die Ansicht vom Platz weiß: den Stand, den der Plan geliefert
// hat, auch beim ersten Umsetzen und in eine andere Halle, und das Gefährt, das
// auf dem Platz steht. Ein anderes Gefährt auf dem Platz ändert dessen Stand nicht.
func TestMoveSpotPreconditions(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Vorbedingung", `{}`)
	other := testHall(t, h, garage, "Vorbedingung 2", `{}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	spot := testSpot(t, h, hall, "P1", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	far := testSpot(t, h, hall, "P2", `{"x":1,"y":20,"w":5,"h":2,"rot":0}`)
	assign := func(spotID, vehicle int64) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE spot_id=$1`, spotID); err != nil {
			t.Fatal(err)
		}
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spotID, vehicle); err != nil {
			t.Fatal(err)
		}
	}
	assign(spot, vidA)
	assign(far, vidB)
	// Der Stand eines Platzes, Zeichen für Zeichen wie ihn der Plan liefert.
	planVersion := func(hallID, spotID int64) string {
		t.Helper()
		var plan struct {
			Spots []struct {
				ID        int64  `json:"id"`
				UpdatedAt string `json:"updated_at"`
			} `json:"spots"`
		}
		w := callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", strconv.FormatInt(hallID, 10), "")
		if err := json.Unmarshal(w.Body.Bytes(), &plan); err != nil {
			t.Fatal(err)
		}
		for _, s := range plan.Spots {
			if s.ID == spotID && s.UpdatedAt != "" {
				return s.UpdatedAt
			}
		}
		t.Fatalf("plan of hall %d does not carry spot %d with updated_at", hallID, spotID)
		return ""
	}
	type moved struct {
		ID      int64  `json:"id"`
		Version string `json:"version"`
	}
	move := func(spotID int64, body string) (*httptest.ResponseRecorder, moved) {
		w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spotID, 10), body)
		var res moved
		_ = json.Unmarshal(w.Body.Bytes(), &res)
		return w, res
	}
	changed := func(what string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"changed"`) {
			t.Fatalf("%s: %d %s, want 409 changed", what, w.Code, w.Body.String())
		}
	}
	a, b := strconv.FormatInt(vidA, 10), strconv.FormatInt(vidB, 10)
	// Erstes Umsetzen: ein anderer hat den Platz versetzt, seit der Plan geladen wurde.
	seen := planVersion(hall, spot)
	if w, _ := move(spot, `{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("foreign move: %d", w.Code)
	}
	first := `{"geometry":{"x":30,"y":1,"w":5,"h":2,"rot":0},"vehicle_id":` + a + `,"expect_version":"`
	w, _ := move(spot, first+seen+`"}`)
	changed("first move of a spot that was moved since the plan loaded", w)
	var x float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 10 {
		t.Fatalf("refused first move wrote the spot: x %v, want 10", x)
	}
	// Mit dem Stand des neu geladenen Plans geht es.
	w, mine := move(spot, first+planVersion(hall, spot)+`"}`)
	if w.Code != http.StatusOK || mine.Version == "" {
		t.Fatalf("first move with the plan's version: %d %s", w.Code, w.Body.String())
	}
	if got := planVersion(hall, spot); got != mine.Version {
		t.Fatalf("plan carries %q, the move answered %q: not the same text", got, mine.Version)
	}
	// Inzwischen steht ein anderes Gefährt auf dem Platz: das schreibt nur die
	// Gefährte, der Stand des Platzes bleibt.
	assign(spot, vidB)
	if got := planVersion(hall, spot); got != mine.Version {
		t.Fatalf("assigning a vehicle changed the spot version: %q, was %q", got, mine.Version)
	}
	undo := `{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0},"expect_version":"` + mine.Version + `","vehicle_id":`
	w, _ = move(spot, undo+a+`}`)
	changed("undo after another vehicle took the spot", w)
	// Auch ein geräumter Platz ist nicht mehr der, den die Ansicht zeigte.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE spot_id=$1`, spot); err != nil {
		t.Fatal(err)
	}
	w, _ = move(spot, undo+a+`}`)
	changed("undo of a spot nobody stands on any more", w)
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 30 {
		t.Fatalf("refused undo wrote the spot: x %v, want 30", x)
	}
	// Ein leerer Platz, wie ihn die Ansicht zeigte, lässt sich versetzen (hin und zurück).
	empty := `,"expect_empty":true,"expect_version":"`
	w, there := move(spot, `{"geometry":{"x":40,"y":1,"w":5,"h":2,"rot":0}`+empty+mine.Version+`"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("move of an empty spot expected empty: %d %s", w.Code, w.Body.String())
	}
	w, back := move(spot, `{"geometry":{"x":30,"y":1,"w":5,"h":2,"rot":0}`+empty+there.Version+`"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("undo of the move of an empty spot: %d %s", w.Code, w.Body.String())
	}
	// Steht inzwischen ein Gefährt dort, würde es mitversetzt: der Stand des
	// Platzes merkt das nicht, die Angabe "leer" schon.
	assign(spot, vidA)
	w, _ = move(spot, `{"geometry":{"x":40,"y":1,"w":5,"h":2,"rot":0}`+empty+back.Version+`"}`)
	changed("move of a spot believed empty that a vehicle took", w)
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 30 {
		t.Fatalf("refused move of a spot believed empty wrote it: x %v, want 30", x)
	}
	// Steht das Gefährt wieder dort und ist der Platz unverändert, geht das Undo.
	undo = `{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0},"expect_version":"` + back.Version + `","vehicle_id":`
	if w, _ := move(spot, undo+a+`}`); w.Code != http.StatusOK {
		t.Fatalf("undo with the same vehicle and version: %d %s", w.Code, w.Body.String())
	}
	// Ohne die Felder gilt keine Vorbedingung (bisherige Ansicht).
	if w, _ := move(spot, `{"geometry":{"x":12,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("move without preconditions: %d", w.Code)
	}
	// In eine andere Halle: derselbe Stand, dasselbe Gefährt.
	cross := `{"hall_id":` + strconv.FormatInt(other, 10) + `,"geometry":{"x":1,"y":1,"w":5,"h":2,"rot":0},"vehicle_id":`
	seen = planVersion(hall, spot)
	if w, _ := move(spot, `{"geometry":{"x":14,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("foreign move: %d", w.Code)
	}
	w, _ = move(spot, cross+a+`,"expect_version":"`+seen+`"}`)
	changed("move into another hall of a spot that was moved since", w)
	w, _ = move(spot, cross+b+`,"expect_version":"`+planVersion(hall, spot)+`"}`)
	changed("move into another hall with the wrong vehicle", w)
	var n int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE hall_id=$1`, other).Scan(&n)
	if n != 0 {
		t.Fatalf("refused moves left %d spots in the other hall", n)
	}
	w, crossed := move(spot, cross+a+`,"expect_version":"`+planVersion(hall, spot)+`"}`)
	if w.Code != http.StatusOK || crossed.ID == spot {
		t.Fatalf("move into another hall with the plan's version: %d %s", w.Code, w.Body.String())
	}
	if got := planVersion(other, crossed.ID); got != crossed.Version {
		t.Fatalf("plan of the other hall carries %q, the move answered %q", got, crossed.Version)
	}
}

// Platzieren und Umsetzen nennen den Grundriss-Stand, gegen den die Position
// berechnet wurde. Ist inzwischen ein anderer Grundriss veröffentlicht, wird nichts
// geschrieben; beim Umsetzen in eine andere Halle zählt der Stand der Zielhalle.
func TestPlacementChecksLayoutRevision(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Stand", `{"Wm":20}`)
	other := testHall(t, h, garage, "Stand 2", `{"Wm":20}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	id, otherID := strconv.FormatInt(hall, 10), strconv.FormatInt(other, 10)
	place := func(hallID string, vehicle int64, x int, rev string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hallID,
			`{"vehicle_id":`+strconv.FormatInt(vehicle, 10)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0}`+rev+`}`)
	}
	move := func(spotID int64, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spotID, 10), body)
	}
	stale := func(what string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"layout_changed"`) {
			t.Fatalf("%s: %d %s, want 409 layout_changed", what, w.Code, w.Body.String())
		}
	}
	spots := func(hallID int64) (n int) {
		t.Helper()
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE hall_id=$1`, hallID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	var res struct {
		ID int64 `json:"id"`
	}
	w := place(id, vidA, 1, `,"hall_rev":0`)
	if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &res) != nil {
		t.Fatalf("place against the current layout: %d %s", w.Code, w.Body.String())
	}
	spot := res.ID
	// Ein anderer veröffentlicht einen neuen Grundriss.
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id, `{"name":"Stand","geometry":{"Wm":21},"rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("layout save: %d", c)
	}
	stale("place against the previous layout", place(id, vidB, 10, `,"hall_rev":0`))
	if spots(hall) != 1 {
		t.Fatalf("a refused placement left a spot: %d spots", spots(hall))
	}
	stale("move against the previous layout", move(spot, `{"geometry":{"x":10,"y":1,"w":2,"h":5,"rot":0},"hall_rev":0}`))
	var x float64
	_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x)
	if x != 1 {
		t.Fatalf("refused move wrote the spot: x %v, want 1", x)
	}
	if w := move(spot, `{"geometry":{"x":10,"y":1,"w":2,"h":5,"rot":0},"hall_rev":1}`); w.Code != http.StatusOK {
		t.Fatalf("move against the current layout: %d %s", w.Code, w.Body.String())
	}
	// Ohne hall_rev wird nichts verglichen (bisherige Ansicht).
	if w := place(id, vidB, 15, ``); w.Code != http.StatusCreated {
		t.Fatalf("place without hall_rev: %d %s", w.Code, w.Body.String())
	}
	// In die andere Halle zählt deren Stand (0), nicht der der Herkunft (1).
	cross := `{"hall_id":` + otherID + `,"geometry":{"x":1,"y":1,"w":2,"h":5,"rot":0},"hall_rev":`
	stale("move into another hall with the source hall's revision", move(spot, cross+`1}`))
	if spots(other) != 0 {
		t.Fatalf("a refused move left a spot in the other hall: %d", spots(other))
	}
	if w := move(spot, cross+`0}`); w.Code != http.StatusOK {
		t.Fatalf("move into another hall with its revision: %d %s", w.Code, w.Body.String())
	}
	if spots(other) != 1 {
		t.Fatalf("spots in the other hall: %d, want 1", spots(other))
	}
}

// Abstand auf einer Halle mit leerem Alt-Grundriss ([] oder null): der Plan
// zeichnet sie als Standardhalle und bietet den Dialog an.
func TestUpdateHallSettingsLegacyLayout(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	put := func(hallID int64, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHallSettings, http.MethodPut, "/api/halls/x/settings", strconv.FormatInt(hallID, 10), body)
	}
	for name, stored := range map[string]string{"Alt Liste": `[]`, "Alt null": `null`} {
		hall := testHall(t, h, garage, name, stored)
		if w := put(hall, `{"settings":{"buffer":true,"bufferM":0.4},"rev":0}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":1`) {
			t.Fatalf("%s: %d %s, want 200 and rev 1", stored, w.Code, w.Body.String())
		}
		var geom string
		_ = h.Pool.QueryRow(ctx, `SELECT geometry::text FROM halls WHERE id=$1`, hall).Scan(&geom)
		var got map[string]map[string]any
		if err := json.Unmarshal([]byte(geom), &got); err != nil || len(got) != 1 || got["settings"]["buffer"] != true || got["settings"]["bufferM"] != 0.4 {
			t.Fatalf("%s became %s, want only the settings", stored, geom)
		}
	}
	// Eine Liste mit Inhalt ist kein leerer Alt-Grundriss.
	list := testHall(t, h, garage, "Alt voll", `[1]`)
	if c := put(list, `{"settings":{"buffer":true},"rev":0}`).Code; c != http.StatusBadRequest {
		t.Fatalf("non-empty list: %d, want 400", c)
	}
	if hallRev(t, h, list) != 0 {
		t.Fatal("a refused request advanced rev")
	}
}

// Die Größengrenze eines Grundrisses gilt auch für das Ergebnis des Abstand-Dialogs.
func TestUpdateHallSettingsSizeCap(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	put := func(hallID int64, body string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateHallSettings, http.MethodPut, "/api/halls/x/settings", strconv.FormatInt(hallID, 10), body)
	}
	// {"pad":"…"} mit genau maxGeometryLen Bytes: das Speichern nimmt es noch an.
	padded := func(room int) string {
		return `{"pad":"` + strings.Repeat("x", maxGeometryLen-len(`{"pad":""}`)-room) + `"}`
	}
	full := testHall(t, h, garage, "Voll", `{}`)
	fullID := strconv.FormatInt(full, 10)
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", fullID, `{"name":"Voll","geometry":`+padded(0)+`,"rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("layout at the cap: %d", c)
	}
	audits := func(hallID int64) (n int) {
		t.Helper()
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE entity='hall' AND entity_id=$1`, hallID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := audits(full)
	if w := put(full, `{"settings":{"buffer":true},"rev":1}`); w.Code != http.StatusBadRequest {
		t.Fatalf("patch that grows the layout over the cap: %d %s, want 400", w.Code, w.Body.String())
	}
	var hasSettings bool
	_ = h.Pool.QueryRow(ctx, `SELECT geometry ? 'settings' FROM halls WHERE id=$1`, full).Scan(&hasSettings)
	if hasSettings || hallRev(t, h, full) != 1 || audits(full) != before {
		t.Fatalf("refused patch left traces: settings %v, rev %d, audit entries %d (were %d)", hasSettings, hallRev(t, h, full), audits(full), before)
	}
	// Bleibt das Ergebnis unter der Grenze, geht derselbe Patch durch. Die Datenbank
	// gibt den Grundriss mit Leerzeichen aus; die zählen nicht mit.
	room := testHall(t, h, garage, "Fast voll", padded(len(`,"settings":{"buffer":true}`)))
	if w := put(room, `{"settings":{"buffer":true},"rev":0}`); w.Code != http.StatusOK {
		t.Fatalf("patch that stays within the cap: %d %s", w.Code, w.Body.String())
	}
	if hallRev(t, h, room) != 1 {
		t.Fatalf("rev %d, want 1", hallRev(t, h, room))
	}
}

// Löschen mit Vorbedingung (Undo des Platzierens): hat ein anderer den Platz
// inzwischen versetzt oder neu belegt, bleibt er stehen. Ohne Angaben löscht die
// Anfrage wie bisher.
func TestDeleteSpotPreconditions(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Bedingtes Löschen", `{}`)
	_, vidA, _ := seasonFixture(t, h, "")
	_, vidB, _ := seasonFixture(t, h, "")
	spot := testSpot(t, h, hall, "D1", `{"x":1,"y":1,"w":5,"h":2,"rot":0}`)
	setVehicle := func(vehicle int64) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=NULL WHERE spot_id=$1`, spot); err != nil {
			t.Fatal(err)
		}
		if vehicle == 0 {
			return
		}
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, vehicle); err != nil {
			t.Fatal(err)
		}
	}
	// Der Stand des Platzes, wie ihn der Plan liefert.
	planVersion := func() string {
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
		t.Fatalf("plan does not carry spot %d with updated_at", spot)
		return ""
	}
	del := func(query string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/api/spots/x"+query, strconv.FormatInt(spot, 10), "")
	}
	kept := func(what string, w *httptest.ResponseRecorder, wantCode int, wantBody string) {
		t.Helper()
		if w.Code != wantCode || !strings.Contains(w.Body.String(), wantBody) {
			t.Fatalf("%s: %d %s, want %d with %s", what, w.Code, w.Body.String(), wantCode, wantBody)
		}
		var n int
		_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&n)
		if n != 1 {
			t.Fatalf("%s: the spot was deleted", what)
		}
	}
	a, b := strconv.FormatInt(vidA, 10), strconv.FormatInt(vidB, 10)
	setVehicle(vidA)
	seen := "?expect_version=" + url.QueryEscape(planVersion())
	// Ein anderer versetzt den Platz: das Undo des Platzierens nimmt ihn nicht weg.
	if w := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(spot, 10),
		`{"geometry":{"x":10,"y":1,"w":5,"h":2,"rot":0}}`); w.Code != http.StatusOK {
		t.Fatalf("foreign move: %d", w.Code)
	}
	kept("delete of a spot that was moved since", del(seen+"&vehicle_id="+a), http.StatusConflict, `"code":"changed"`)
	var onSpot *int64
	_ = h.Pool.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id=$1`, vidA).Scan(&onSpot)
	if onSpot == nil || *onSpot != spot {
		t.Fatalf("refused delete freed the vehicle: spot %v", onSpot)
	}
	// Stand aktuell, aber ein anderes Gefährt, oder keines, steht dort.
	seen = "?expect_version=" + url.QueryEscape(planVersion())
	setVehicle(vidB)
	kept("delete with another vehicle on the spot", del(seen+"&vehicle_id="+a), http.StatusConflict, `"code":"changed"`)
	kept("delete of a spot believed empty that is taken", del(seen+"&expect_empty=1"), http.StatusConflict, `"code":"changed"`)
	kept("delete naming only the wrong vehicle", del("?vehicle_id="+a), http.StatusConflict, `"code":"changed"`)
	setVehicle(0)
	kept("delete of a spot nobody stands on any more", del(seen+"&vehicle_id="+b), http.StatusConflict, `"code":"changed"`)
	// Eine unlesbare Vorbedingung ist keine fehlende.
	kept("unreadable version", del("?expect_version=gestern"), http.StatusBadRequest, "invalid precondition")
	kept("unreadable vehicle", del(seen+"&vehicle_id=x"), http.StatusBadRequest, "invalid precondition")
	// Ein genannter, aber leerer Schlüssel auch nicht: sonst löschte er unbedingt.
	for _, query := range []string{"?expect_version=", "?vehicle_id=", "?expect_empty=", "?expect_version", "?expect_empty=0",
		seen + "&vehicle_id=", "?expect_version=&vehicle_id=" + b} {
		kept("blank precondition "+query, del(query), http.StatusBadRequest, "invalid precondition")
	}
	// Unverändert: weg damit, das Gefährt ist frei, das Protokoll nennt den Platz.
	setVehicle(vidB)
	if w := del(seen + "&vehicle_id=" + b); w.Code != http.StatusOK {
		t.Fatalf("delete of an unchanged spot: %d %s", w.Code, w.Body.String())
	}
	var n int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&n)
	_ = h.Pool.QueryRow(ctx, `SELECT spot_id FROM vehicles WHERE id=$1`, vidB).Scan(&onSpot)
	var summary string
	_ = h.Pool.QueryRow(ctx, `SELECT summary FROM audit_log WHERE entity='spot' AND entity_id=$1 AND action='delete'`, spot).Scan(&summary)
	if n != 0 || onSpot != nil || summary != "deleted spot D1" {
		t.Fatalf("after the delete: %d spots, vehicle on %v, audit %q", n, onSpot, summary)
	}
	if c := del(seen + "&vehicle_id=" + b).Code; c != http.StatusNotFound {
		t.Fatalf("conditional delete of a deleted spot: %d, want 404", c)
	}
	// Ein leerer Platz mit expect_empty, und ohne Angaben wie bisher.
	spot = testSpot(t, h, hall, "D2", `{"x":1,"y":10,"w":5,"h":2,"rot":0}`)
	if w := del("?expect_empty=1&expect_version=" + url.QueryEscape(planVersion())); w.Code != http.StatusOK {
		t.Fatalf("delete of an empty spot expected empty: %d %s", w.Code, w.Body.String())
	}
	spot = testSpot(t, h, hall, "D3", `{"x":1,"y":20,"w":5,"h":2,"rot":0}`)
	setVehicle(vidA)
	if w := del(""); w.Code != http.StatusOK {
		t.Fatalf("delete without preconditions: %d %s", w.Code, w.Body.String())
	}
}

// Übernehmen gilt für die Stellungen, die die Prüfung gezeigt hat: wurde seither
// ein Gefährt versetzt, hinzugestellt oder weggenommen, bleibt der Grundriss stehen.
func TestApplyHallDraftChecksSpotsSeen(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Geprüft", `{"Wm":10}`)
	id := strconv.FormatInt(hall, 10)
	a := testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	testSpot(t, h, hall, "B", `{"x":5,"y":1,"w":2,"h":5,"rot":0}`)
	// seen: die Plätze, wie sie der Plan gerade liefert.
	seen := func() string {
		t.Helper()
		var plan struct {
			Spots []struct {
				ID      int64  `json:"id"`
				Version string `json:"updated_at"`
			} `json:"spots"`
		}
		w := callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/api/halls/x/plan", id, "")
		if err := json.Unmarshal(w.Body.Bytes(), &plan); err != nil {
			t.Fatal(err)
		}
		parts := make([]string, 0, len(plan.Spots))
		for _, s := range plan.Spots {
			parts = append(parts, `{"id":`+strconv.FormatInt(s.ID, 10)+`,"version":"`+s.Version+`"}`)
		}
		return "[" + strings.Join(parts, ",") + "]"
	}
	w := callJSONRaw(h, h.SaveHallDraft, http.MethodPut, "/api/halls/x/draft", id, `{"geometry":{"Wm":20},"base_rev":0}`)
	if w.Code != http.StatusOK {
		t.Fatalf("save draft: %d", w.Code)
	}
	at := savedAt(t, w)
	apply := func(rev int, seenAt, spots string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id,
			`{"geometry":{"Wm":30},"rev":`+strconv.Itoa(rev)+`,"seen_at":"`+seenAt+`"`+spots+`}`)
	}
	refused := func(what string, w *httptest.ResponseRecorder, wantCode int, wantBody string) {
		t.Helper()
		if w.Code != wantCode || !strings.Contains(w.Body.String(), wantBody) {
			t.Fatalf("%s: %d %s, want %d with %s", what, w.Code, w.Body.String(), wantCode, wantBody)
		}
		var live, draft int
		_ = h.Pool.QueryRow(ctx, `SELECT (geometry->>'Wm')::int, (draft_geometry->>'Wm')::int FROM halls WHERE id=$1`, hall).Scan(&live, &draft)
		if live != 10 || draft != 20 || hallRev(t, h, hall) != 0 {
			t.Fatalf("%s: live %d draft %d rev %d, want 10, 20 and 0", what, live, draft, hallRev(t, h, hall))
		}
	}
	before := seen()
	// Ein Platz wird versetzt.
	if c := callJSONRaw(h, h.MoveSpot, http.MethodPost, "/api/spots/x/move", strconv.FormatInt(a, 10),
		`{"geometry":{"x":1,"y":3,"w":2,"h":5,"rot":0}}`).Code; c != http.StatusOK {
		t.Fatalf("move: %d", c)
	}
	refused("apply after a spot was moved", apply(0, at, `,"spots_seen":`+before), http.StatusConflict, `"code":"spots_changed"`)
	// Ein Platz kommt hinzu.
	before = seen()
	c := testSpot(t, h, hall, "C", `{"x":1,"y":7,"w":2,"h":2,"rot":0}`)
	refused("apply after a spot was added", apply(0, at, `,"spots_seen":`+before), http.StatusConflict, `"code":"spots_changed"`)
	refused("apply by an editor that saw no spots", apply(0, at, `,"spots_seen":[]`), http.StatusConflict, `"code":"spots_changed"`)
	// Ein Platz fällt weg.
	before = seen()
	if _, err := h.Pool.Exec(ctx, `DELETE FROM spots WHERE id=$1`, c); err != nil {
		t.Fatal(err)
	}
	refused("apply after a spot was removed", apply(0, at, `,"spots_seen":`+before), http.StatusConflict, `"code":"spots_changed"`)
	// Reihenfolge: erst der Entwurf, dann der Stand des Grundrisses, dann die Plätze.
	refused("stale draft and stale spots", apply(0, "2001-01-01T00:00:00Z", `,"spots_seen":[]`), http.StatusConflict, `"code":"draft_changed"`)
	w = apply(7, at, `,"spots_seen":[]`)
	refused("stale revision and stale spots", w, http.StatusConflict, `"rev":0`)
	if strings.Contains(w.Body.String(), "spots_changed") {
		t.Fatalf("stale revision answered as spots_changed: %s", w.Body.String())
	}
	// Kein Plan: ein doppelt genannter Platz, eine unlesbare Version.
	one := `{"id":` + strconv.FormatInt(a, 10) + `,"version":"2001-01-01T00:00:00Z"}`
	refused("a spot named twice", apply(0, at, `,"spots_seen":[`+one+`,`+one+`]`), http.StatusBadRequest, "spots_seen")
	refused("an unreadable version", apply(0, at, `,"spots_seen":[{"id":1,"version":"gestern"}]`), http.StatusBadRequest, "invalid request body")
	// Unverändert seit der Prüfung: veröffentlicht.
	if w := apply(0, at, `,"spots_seen":`+seen()); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"rev":1`) {
		t.Fatalf("apply with the spots as seen: %d %s", w.Code, w.Body.String())
	}
	// Ohne spots_seen wie bisher, auch wenn sich Plätze geändert haben.
	testSpot(t, h, hall, "D", `{"x":1,"y":7,"w":2,"h":2,"rot":0}`)
	if w := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply", id, `{"geometry":{"Wm":40},"rev":1}`); w.Code != http.StatusOK {
		t.Fatalf("apply without spots_seen: %d %s", w.Code, w.Body.String())
	}
	// Eine Halle ohne Plätze und ein Editor, der keine sah.
	if w := callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/api/halls/x/draft/apply",
		strconv.FormatInt(testHall(t, h, garage, "Leer", `{"Wm":10}`), 10), `{"geometry":{"Wm":40},"rev":0,"spots_seen":[]}`); w.Code != http.StatusOK {
		t.Fatalf("apply to a hall without spots: %d %s", w.Code, w.Body.String())
	}
}
