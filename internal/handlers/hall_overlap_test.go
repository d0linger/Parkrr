package handlers

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The one overlap rule of spot writes, shared with the browser: the same table
// is read by the node test of serverOverlap (web/static/js/geometry.js), so the
// planner refuses locally exactly what the server would answer 409 occupied.
func TestOverlapCasesFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "fixtures", "overlap-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	type rect struct{ X, Y, W, H, Rot float64 }
	var cases []struct {
		Name    string `json:"name"`
		A, B    rect
		Overlap bool `json:"overlap"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range cases {
		a, b := footprint(c.A), footprint(c.B)
		if got := footprintsOverlap(a, b); got != c.Overlap {
			t.Errorf("%s: overlap %v, want %v", c.Name, got, c.Overlap)
		}
		if got := footprintsOverlap(b, a); got != c.Overlap {
			t.Errorf("%s (swapped): overlap %v, want %v", c.Name, got, c.Overlap)
		}
	}
}

// Same cases as quadsOverlap in plan-core.js: flush is not an overlap, more than
// a centimeter into each other is, and a turned footprint is tested as it stands.
func TestFootprintsOverlap(t *testing.T) {
	base := footprint{X: 0, Y: 0, W: 5, H: 2}
	cases := []struct {
		name string
		a, b footprint
		want bool
	}{
		{"same place", base, base, true},
		{"flush side by side", base, footprint{X: 0, Y: 2, W: 5, H: 2}, false},
		{"flush end to end", base, footprint{X: 5, Y: 0, W: 5, H: 2}, false},
		{"within the tolerance", base, footprint{X: 0, Y: 1.995, W: 5, H: 2}, false},
		{"past the tolerance", base, footprint{X: 0, Y: 1.97, W: 5, H: 2}, true},
		{"apart", base, footprint{X: 20, Y: 20, W: 5, H: 2}, false},
		{"one inside the other", base, footprint{X: 1, Y: 0.5, W: 1, H: 1}, true},
		{"corner touch", base, footprint{X: 5, Y: 2, W: 5, H: 2}, false},
		// 5 × 2 turned by 90° about its center (2.5, 4) covers x 1.5–3.5, y 1.5–6.5.
		{"turned into the other", base, footprint{X: 0, Y: 3, W: 5, H: 2, Rot: 90}, true},
		// The same box unturned covers y 3–5 and is clear.
		{"same box not turned", base, footprint{X: 0, Y: 3, W: 5, H: 2}, false},
		// Turned by 90° about (2.5, 4.5): x 1.5–3.5, y 2–7, flush with the base.
		{"turned and flush", base, footprint{X: 0, Y: 3.5, W: 5, H: 2, Rot: 90}, false},
		// Bounding boxes overlap, the turned rectangles do not: a 45° square whose
		// corner points at the base's corner region but stays outside.
		{"diagonal, boxes overlap only", footprint{X: 0, Y: 0, W: 2, H: 2}, footprint{X: 2, Y: 2, W: 2, H: 2, Rot: 45}, false},
		{"diagonal, overlapping", footprint{X: 0, Y: 0, W: 2, H: 2}, footprint{X: 1.2, Y: 1.2, W: 2, H: 2, Rot: 45}, true},
		{"turned by 180 is the same box", base, footprint{X: 0, Y: 2, W: 5, H: 2, Rot: 180}, false},
		{"no size", base, footprint{X: 1, Y: 1}, false},
	}
	for _, c := range cases {
		if got := footprintsOverlap(c.a, c.b); got != c.want {
			t.Errorf("%s: overlap %v, want %v", c.name, got, c.want)
		}
		if got := footprintsOverlap(c.b, c.a); got != c.want {
			t.Errorf("%s (swapped): overlap %v, want %v", c.name, got, c.want)
		}
	}
}

// A spot geometry is read as the plan reads it: missing values fall back to the
// vehicle, then to the type.
func TestSpotFootprintOf(t *testing.T) {
	l, w := 6.5, 2.4
	cases := []struct {
		name   string
		geom   string
		length *float64
		width  *float64
		typ    string
		want   footprint
	}{
		{"complete", `{"x":3,"y":4,"w":5,"h":2,"rot":90,"status":"busy"}`, &l, &w, "PKW", footprint{3, 4, 5, 2, 90}},
		{"size from the vehicle", `{"x":3,"y":4}`, &l, &w, "PKW", footprint{3, 4, 6.5, 2.4, 0}},
		{"size from the type", `{"x":3,"y":4}`, nil, nil, "Wohnmobil", footprint{3, 4, 7, 2.3, 0}},
		{"empty geometry", `{}`, nil, nil, "", footprint{1, 1, 4.5, 1.9, 0}},
		{"not an object", `[1,2]`, nil, nil, "", footprint{1, 1, 4.5, 1.9, 0}},
		{"null counts as 0", `{"x":null,"y":2,"w":5,"h":2}`, nil, nil, "", footprint{0, 2, 5, 2, 0}},
	}
	for _, c := range cases {
		if got := spotFootprintOf([]byte(c.geom), c.length, c.width, c.typ); got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestSpotExpectMatches(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	stored := []byte(`{"x":1,"y":2,"w":5,"h":2,"rot":90,"status":"busy"}`)
	cases := []struct {
		name   string
		e      spotExpect
		stored []byte
		want   bool
	}{
		{"same", spotExpect{f(1), f(2), f(5), f(2), f(90)}, stored, true},
		{"moved", spotExpect{f(1.5), f(2), f(5), f(2), f(90)}, stored, false},
		{"turned", spotExpect{f(1), f(2), f(5), f(2), f(0)}, stored, false},
		{"nothing named", spotExpect{}, stored, true},
		{"stored without rotation is 0", spotExpect{f(1), f(2), f(5), f(2), f(0)}, []byte(`{"x":1,"y":2,"w":5,"h":2}`), true},
		{"stored without position", spotExpect{X: f(1)}, []byte(`{}`), false},
	}
	for _, c := range cases {
		if got := c.e.matches(c.stored); got != c.want {
			t.Errorf("%s: matches %v, want %v", c.name, got, c.want)
		}
	}
}
