package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/preining/parkrr/internal/usermsg"
)

// Die Platz-Schreibwege (anlegen, ändern, Batch) nennen den
// Grundriss-Stand, gegen den die Position geprüft wurde. Ist inzwischen ein anderer
// Grundriss veröffentlicht, wird nichts geschrieben; ohne hall_rev bleibt alles wie
// bisher.
func TestSpotWritesCheckLayoutRevision(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Stand", `{"Wm":20}`)
	id := strconv.FormatInt(hall, 10)
	spot := testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	spotID := strconv.FormatInt(spot, 10)

	create := func(label, rev string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.CreateSpot, http.MethodPost, "/api/halls/x/spots", id,
			`{"label":"`+label+`","geometry":{"x":10,"y":1,"w":2,"h":5,"rot":0}`+rev+`}`)
	}
	update := func(x int, rev string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", spotID,
			`{"label":"A","geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0}`+rev+`}`)
	}
	batch := func(x int, rev string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.BatchUpdateSpotGeometry, http.MethodPut, "/api/halls/x/spots/geometry", id,
			`{"spots":[{"id":`+spotID+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":2,"h":5,"rot":0}}]`+rev+`}`)
	}
	stale := func(what string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"layout_changed"`) {
			t.Fatalf("%s: %d %s, want 409 layout_changed", what, w.Code, w.Body.String())
		}
	}
	// state: number of spots in the hall and where spot A stands.
	state := func() (n int, x float64) {
		t.Helper()
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE hall_id=$1`, hall).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if err := h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float FROM spots WHERE id=$1`, spot).Scan(&x); err != nil {
			t.Fatal(err)
		}
		return n, x
	}

	// Ein anderer veröffentlicht einen neuen Grundriss: Stand 0 -> 1.
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", id, `{"name":"Stand","geometry":{"Wm":21},"rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("layout save: %d", c)
	}
	stale("create against the previous layout", create("B", `,"hall_rev":0`))
	stale("update against the previous layout", update(2, `,"hall_rev":0`))
	stale("batch against the previous layout", batch(3, `,"hall_rev":0`))
	if n, x := state(); n != 1 || x != 1 {
		t.Fatalf("refused writes changed the hall: %d spots, x %v; want 1 spot at x 1", n, x)
	}

	if w := create("B", `,"hall_rev":1`); w.Code != http.StatusCreated {
		t.Fatalf("create against the current layout: %d %s", w.Code, w.Body.String())
	}
	if w := update(2, `,"hall_rev":1`); w.Code != http.StatusOK {
		t.Fatalf("update against the current layout: %d %s", w.Code, w.Body.String())
	}
	if n, x := state(); n != 2 || x != 2 {
		t.Fatalf("after create and update: %d spots, x %v; want 2 spots, x 2", n, x)
	}
	if w := batch(3, `,"hall_rev":1`); w.Code != http.StatusOK {
		t.Fatalf("batch against the current layout: %d %s", w.Code, w.Body.String())
	}
	if _, x := state(); x != 3 {
		t.Fatalf("after the batch: x %v, want 3", x)
	}

	// Ohne hall_rev wird nichts verglichen.
	if w := create("C", ``); w.Code != http.StatusCreated {
		t.Fatalf("create without hall_rev: %d %s", w.Code, w.Body.String())
	}
	if w := update(4, ``); w.Code != http.StatusOK {
		t.Fatalf("update without hall_rev: %d %s", w.Code, w.Body.String())
	}
	if n, x := state(); n != 3 || x != 4 {
		t.Fatalf("after writes without hall_rev: %d spots, x %v; want 3 spots, x 4", n, x)
	}
	if w := batch(5, ``); w.Code != http.StatusOK {
		t.Fatalf("batch without hall_rev: %d %s", w.Code, w.Body.String())
	}
	if _, x := state(); x != 5 {
		t.Fatalf("after the batch without hall_rev: x %v, want 5", x)
	}

	// Mit hall_rev bleiben die bisherigen Antworten: unbekannter Platz, unbekannte Halle.
	if c := callJSONRaw(h, h.UpdateSpot, http.MethodPut, "/api/spots/x", "999999999",
		`{"label":"A","geometry":{"x":1,"y":1,"w":2,"h":5,"rot":0},"hall_rev":1}`).Code; c != http.StatusNotFound {
		t.Fatalf("update of an unknown spot with hall_rev: %d, want 404", c)
	}
	if c := callJSONRaw(h, h.CreateSpot, http.MethodPost, "/api/halls/x/spots", "999999999",
		`{"label":"A","geometry":{"x":1,"y":1,"w":2,"h":5,"rot":0},"hall_rev":1}`).Code; c != http.StatusNotFound {
		t.Fatalf("create in an unknown hall with hall_rev: %d, want 404", c)
	}
	// Ein doppelter Name bleibt 409 ohne Code, auch in der Transaktion.
	if w := create("B", `,"hall_rev":1`); w.Code != http.StatusConflict || strings.Contains(w.Body.String(), `"code"`) {
		t.Fatalf("duplicate label with hall_rev: %d %s, want 409 without code", w.Code, w.Body.String())
	}
}

// Das automatische Anordnen löscht Plätze, bevor es den Rest speichert: gegen
// einen inzwischen geänderten Grundriss bleibt auch das Löschen aus.
func TestDeleteSpotChecksLayoutRevision(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Löschen", `{"Wm":20}`)
	spot := testSpot(t, h, hall, "A", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	del := func(query string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/api/spots/x"+query, strconv.FormatInt(spot, 10), "")
	}
	if c := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", strconv.FormatInt(hall, 10),
		`{"name":"Löschen","geometry":{"Wm":21},"rev":0}`).Code; c != http.StatusOK {
		t.Fatalf("layout save: %d", c)
	}
	for _, c := range []struct {
		query, body string
		code        int
	}{
		{"?hall_rev=0", `"code":"layout_changed"`, http.StatusConflict},
		{"?hall_rev=0&expect_empty=1", `"code":"layout_changed"`, http.StatusConflict},
		{"?hall_rev=", usermsg.German("invalid precondition"), http.StatusBadRequest},
		{"?hall_rev", usermsg.German("invalid precondition"), http.StatusBadRequest},
		{"?hall_rev=x", usermsg.German("invalid precondition"), http.StatusBadRequest},
		{"?hall_rev=1&expect_empty=", usermsg.German("invalid precondition"), http.StatusBadRequest},
	} {
		w := del(c.query)
		var n int
		_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&n)
		if w.Code != c.code || !strings.Contains(w.Body.String(), c.body) || n != 1 {
			t.Fatalf("delete %s: %d %s, %d spots; want %d with %s and the spot kept", c.query, w.Code, w.Body.String(), n, c.code, c.body)
		}
	}
	if w := del("?hall_rev=1"); w.Code != http.StatusOK {
		t.Fatalf("delete against the current layout: %d %s", w.Code, w.Body.String())
	}
	var n int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=$1`, spot).Scan(&n)
	if n != 0 {
		t.Fatal("the spot was not deleted")
	}
}
