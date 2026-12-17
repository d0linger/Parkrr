package handlers

import (
	"context"
	"net/http"
	"strconv"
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
