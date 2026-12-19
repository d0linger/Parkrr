package handlers

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// The trail compares numbers by their exact value; an origin shift moves spots
// whose position is stored as numeric strings, and refuses one it cannot move.

func TestGeometryAuditExactNumbers(t *testing.T) {
	for _, c := range []struct {
		a, b string
		same bool
	}{
		{`{"x":9007199254740992}`, `{"x":9007199254740993}`, false},
		{`{"x":2}`, `{"x":2.0}`, true},
		{`{"x":0.1}`, `{"x":1e-1}`, true},
		{`{"x":"2"}`, `{"x":2}`, false},
		{`{"x":1} {"x":1}`, `{"x":1}`, false},
	} {
		before, after := geometryAudit([]byte(c.a), []byte(c.b))
		if (before == after) != c.same {
			t.Errorf("%s → %s: %q / %q, same=%v", c.a, c.b, before, after, c.same)
		}
	}
}

func TestLayoutShiftNumericStringPositions(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	f := newBatchFixture(t, h)
	hall := idStr(f.hall)
	str := testSpot(t, h, f.hall, "S", `{"x":"5","y":" 4.5 ","w":2,"h":5,"rot":0}`)
	shift := `{"name":"Anordnen","geometry":{"Wm":41},"rev":0,"shift":{"dx":0.2,"dy":-0.5}}`
	if w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", hall, shift); w.Code != http.StatusOK {
		t.Fatalf("shift: %d %s", w.Code, w.Body.String())
	}
	var x, y float64
	var kind string
	if err := h.Pool.QueryRow(ctx, `SELECT (geometry->>'x')::float, (geometry->>'y')::float, jsonb_typeof(geometry->'x') FROM spots WHERE id=$1`, str).Scan(&x, &y, &kind); err != nil {
		t.Fatal(err)
	}
	if x != 5.2 || y != 4 || kind != "number" {
		t.Fatalf("string position after the shift: %v|%v (%s), want 5.2|4 as number", x, y, kind)
	}
	// A position the shift cannot read, or a missing coordinate, refuses the whole
	// save: no spot moves, the layout keeps its revision.
	for i, geom := range []string{`{"x":"links","y":1,"w":2,"h":5,"rot":0}`, `{"x":5,"w":2,"h":5,"rot":0}`, `{"y":5,"w":2,"h":5,"rot":0}`, `{"x":5,"y":null,"w":2,"h":5,"rot":0}`} {
		odd := testSpot(t, h, f.hall, fmt.Sprintf("O%d", i), geom)
		before := f.state(t, h)
		w := callJSONRaw(h, h.UpdateHall, http.MethodPut, "/api/halls/x", hall, strings.Replace(shift, `"rev":0`, `"rev":1`, 1))
		wantConflict(t, "an unreadable position "+geom, w, "changed")
		if !strings.Contains(w.Body.String(), `"id":`+idStr(odd)) {
			t.Fatalf("refusal of %s does not name the spot: %s", geom, w.Body.String())
		}
		if after := f.state(t, h); after != before || hallRev(t, h, f.hall) != 1 {
			t.Fatalf("refused shift of %s wrote something (rev %d)", geom, hallRev(t, h, f.hall))
		}
		if _, err := h.Pool.Exec(ctx, `DELETE FROM spots WHERE id=$1`, odd); err != nil {
			t.Fatal(err)
		}
	}
}
