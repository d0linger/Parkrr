package handlers

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

func TestPlaceNameFor(t *testing.T) {
	hall := []byte(`{"excl":[
		{"kind":"stell","name":"A10","x":0,"y":0,"w":6,"h":3,"rot":0},
		{"kind":"stell","name":"A2","x":10,"y":0,"w":6,"h":3,"rot":90},
		{"kind":"stell","x":20,"y":0,"w":6,"h":3},
		{"kind":"lane","name":"Gasse","x":0,"y":5,"w":20,"h":2}]}`)
	got := hallPlaces(hall)
	if len(got) != 2 || got[0].Name != "A10" || got[1].Name != "A2" {
		t.Fatalf("places: %+v, want A10 then A2 as in the layout", got)
	}
	if got := sortedPlaces(got); got[0].Name != "A2" || got[1].Name != "A10" {
		t.Fatalf("sorted places: %+v, want A2 then A10", got)
	}
	// Where two places overlap, the plan takes the first of the layout, not the
	// first by name.
	overlap := []byte(`{"excl":[
		{"kind":"stell","name":"B2","x":0,"y":0,"w":6,"h":3},
		{"kind":"stell","name":"A2","x":3,"y":0,"w":6,"h":3}]}`)
	if got := placeNameFor(overlap, []byte(`{"x":3,"y":0.5,"w":2,"h":2}`), nil, nil, ""); got != "B2" {
		t.Errorf("place in an overlap: %q, want B2 (first in the layout)", got)
	}
	if got := placeNameFor(overlap, []byte(`{"x":7,"y":0.5,"w":1,"h":2}`), nil, nil, ""); got != "A2" {
		t.Errorf("place outside the overlap: %q, want A2", got)
	}
	cases := map[string]string{
		`{"x":0.5,"y":0.5,"w":5,"h":2,"rot":0}`: "A10",
		// A2 is turned by 90°: it covers x 11.5–14.5, y −1.5–4.5.
		`{"x":11,"y":2,"w":4,"h":2}`:   "A2",
		`{"x":15,"y":0,"w":2,"h":2}`:   "",
		`{"x":21,"y":0.5,"w":4,"h":2}`: "",
	}
	for spot, want := range cases {
		if got := placeNameFor(hall, []byte(spot), nil, nil, ""); got != want {
			t.Errorf("place of %s: %q, want %q", spot, got, want)
		}
	}
	if placeNameFor([]byte(`{}`), []byte(`{"x":0,"y":0,"w":1,"h":1}`), nil, nil, "") != "" {
		t.Error("a hall without places must not name one")
	}
	// A spot geometry without a size is drawn with the vehicle's measures (parseHall
	// in plan-core.js); the place is the one under the center of that footprint.
	l, wd, far := 4.0, 2.0, 40.0
	if got := placeNameFor(hall, []byte(`{"x":1,"y":1}`), &l, &wd, ""); got != "A10" {
		t.Errorf("spot without a size, vehicle 4 x 2 m: %q, want A10 (center 3/2)", got)
	}
	if got := placeNameFor(hall, []byte(`{"x":1,"y":1}`), &far, &wd, ""); got != "" {
		t.Errorf("spot without a size, vehicle 40 x 2 m: %q, want none (center 21/2)", got)
	}
	// One entry the server cannot read does not cost the places next to it.
	mixed := []byte(`{"excl":[
		{"kind":"wall","x":"links","y":0,"w":1,"h":1},
		{"kind":"stell","name":"A1","x":0,"y":0,"w":6,"h":3},
		"kein Objekt",
		{"kind":"stell","name":7,"x":0,"y":0,"w":6,"h":3},
		{"kind":"stell","name":"A2","x":10,"y":0,"w":"breit","h":3}]}`)
	if got := hallPlaces(mixed); len(got) != 2 || got[0].Name != "A1" || got[1].Name != "A2" {
		t.Errorf("places next to an unreadable entry: %+v, want A1 and A2", got)
	}
	// A place gets the position and size the plan draws it with (parseLayout in
	// plan-core.js): 0 for a missing or unreadable x, y or rot, 1 m for a missing
	// or unreadable w or h, null counts as 0, and no side is under 5 cm.
	defaults := hallPlaces([]byte(`{"excl":[
		{"kind":"stell","name":"D1","x":4,"y":2,"h":3},
		{"kind":"stell","name":"D2"},
		{"kind":"stell","name":"D3","x":"links","y":null,"w":"breit","h":null,"rot":"quer"},
		{"kind":"stell","name":"D4","x":1,"y":1,"w":0,"h":-2}]}`))
	want := []hallPlace{
		{Name: "D1", X: 4, Y: 2, W: 1, H: 3},
		{Name: "D2", W: 1, H: 1},
		{Name: "D3", W: 1, H: 0.05},
		{Name: "D4", X: 1, Y: 1, W: 0.05, H: 0.05},
	}
	if len(defaults) != len(want) {
		t.Fatalf("places with defaults: %+v, want %+v", defaults, want)
	}
	for i := range want {
		if defaults[i] != want[i] {
			t.Errorf("place %s: %+v, want %+v", want[i].Name, defaults[i], want[i])
		}
	}
	// The vehicle in the middle of a place without a width stands on it.
	if got := placeNameFor([]byte(`{"excl":[{"kind":"stell","name":"D1","x":4,"y":2,"h":3}]}`), []byte(`{"x":4.25,"y":3,"w":0.5,"h":1}`), nil, nil, ""); got != "D1" {
		t.Errorf("spot on a place without a width: %q, want D1", got)
	}
	for _, c := range [][2]string{{"A2", "A10"}, {"A9", "B1"}, {"7", "12"}, {"a1", "A2"}} {
		if !naturalLess(c[0], c[1]) || naturalLess(c[1], c[0]) {
			t.Errorf("naturalLess(%q, %q)", c[0], c[1])
		}
	}
}

// Platzschilder: eines je benanntem Platz, auf Wunsch nur eines; Namen sind escaped.
func TestHallPlaceLabels(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Schilder", `{"excl":[
		{"kind":"stell","name":"B2","x":0,"y":0,"w":6,"h":3},
		{"kind":"stell","name":"B1 <b>","x":8,"y":0,"w":6.5,"h":3}]}`)
	get := func(id int64, query string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/api/halls/x/place-labels"+query, nil)
		r.SetPathValue("id", strconv.FormatInt(id, 10))
		rec := httptest.NewRecorder()
		h.HallPlaceLabels(rec, r)
		return rec
	}
	w := get(hall, "")
	body := w.Body.String()
	if w.Code != http.StatusOK || strings.Count(body, `class="label"`) != 2 {
		t.Fatalf("all signs: %d, %d cards", w.Code, strings.Count(body, `class="label"`))
	}
	if strings.Contains(body, "<b>") || !strings.Contains(body, "Platz B1 &lt;b&gt;") || !strings.Contains(body, "6,5 × 3,0 m") {
		t.Fatalf("sign text not escaped or incomplete")
	}
	if strings.Index(body, "Platz B1") > strings.Index(body, "Platz B2") {
		t.Error("signs are not sorted by place name")
	}
	w = get(hall, "?platz=B2")
	if w.Code != http.StatusOK || strings.Count(w.Body.String(), `class="label"`) != 1 {
		t.Fatalf("one sign: %d", w.Code)
	}
	if one := w.Body.String(); !strings.Contains(one, "Platz B2") || strings.Contains(one, "Platz B1") {
		t.Fatal("the single sign is not the one for B2")
	}
	// The QR names the place but no view: scanning a sign must not change the view
	// the browser has stored.
	r := httptest.NewRequest(http.MethodGet, "http://parkrr.test/api/halls/x/place-labels", nil)
	if got, want := h.placeLink(r, hall, "B 2"), "/#/hall/"+strconv.FormatInt(hall, 10)+"?platz=B+2"; !strings.HasSuffix(got, want) || strings.Contains(got, "ansicht") {
		t.Errorf("place link %q, want it to end in %q without a view", got, want)
	}
	if c := get(hall, "?platz=Z9").Code; c != http.StatusNotFound {
		t.Fatalf("unknown place: %d, want 404", c)
	}
	// A stored name of more than 40 characters goes by its first 40, as the plan
	// cuts it: the sign prints that, and the link the plan builds finds it.
	cut := strings.Repeat("x", maxPlaceNameUnits)
	long := testHall(t, h, garage, "Lang", `{"excl":[
		{"kind":"stell","name":"`+cut+`yz","x":0,"y":0,"w":6,"h":3},
		{"kind":"stell","name":"C1","x":8,"y":0,"w":6,"h":3}]}`)
	if w := get(long, ""); w.Code != http.StatusOK || strings.Count(w.Body.String(), `class="label"`) != 2 {
		t.Fatalf("over-long name: %d, %d cards, want 200 and 2", w.Code, strings.Count(w.Body.String(), `class="label"`))
	}
	for _, q := range []string{cut, cut + "yz"} {
		w := get(long, "?platz="+q)
		if body := w.Body.String(); w.Code != http.StatusOK || strings.Count(body, `class="label"`) != 1 ||
			!strings.Contains(body, "Platz "+cut+"<") {
			t.Fatalf("sign of the over-long place asked as %d characters: %d, want 200 with one card naming the first 40", len(q), w.Code)
		}
	}
	// Cut, then trimmed again: the identifier never ends in a blank, and the cut value with its blank still finds the place.
	blank := strings.Repeat("x", maxPlaceNameUnits-1) + " "
	spaced := testHall(t, h, garage, "Leerzeichen", `{"excl":[{"kind":"stell","name":"`+blank+`z","x":0,"y":0,"w":6,"h":3}]}`)
	if c := get(spaced, "?platz="+url.QueryEscape(blank)).Code; c != http.StatusOK {
		t.Fatalf("identifier ending in a blank: %d, want 200", c)
	}
	// A place stored without a width is drawn 1 m wide and offered a sign by the plan.
	narrow := testHall(t, h, garage, "Ohne Breite", `{"excl":[{"kind":"stell","name":"A1","x":0,"y":0,"h":3}]}`)
	if w := get(narrow, "?platz=A1"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "3,0 × 1,0 m") {
		t.Fatalf("sign of a place without a width: %d, want 200 with 3,0 × 1,0 m", w.Code)
	}
	empty := testHall(t, h, garage, "Leer", `{}`)
	if c := get(empty, "").Code; c != http.StatusNotFound {
		t.Fatalf("hall without places: %d, want 404", c)
	}
}

// placeID schneidet wie placeId in plan-core.js: trimmen, 40 Zeichen (Codepunkte), trimmen.
func TestPlaceID(t *testing.T) {
	x39 := strings.Repeat("x", 39)
	for _, c := range []struct{ name, in, want string }{
		{"short", "  A1\t", "A1"},
		{"exactly 40", x39 + "y", x39 + "y"},
		{"41", x39 + "yz", x39 + "y"},
		{"blank at 40 goes", x39 + " z", x39},
		{"BMP characters count once", strings.Repeat("\u00e4", 41), strings.Repeat("\u00e4", 40)},
		{"astral characters count once", strings.Repeat("\U0001F697", 41), strings.Repeat("\U0001F697", 40)},
		{"astral character at 40 stays whole", x39 + "\U0001F697z", x39 + "\U0001F697"},
		{"byte order mark is trimmed", "\uFEFFA1\u00A0", "A1"},
		{"U+0085 is kept", "A1\u0085", "A1\u0085"},
		{"only blanks", " \u2003 ", ""},
	} {
		if got := placeID(c.in); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	got := hallPlaces([]byte(`{"excl":[{"kind":"stell","name":"  ` + x39 + `yz  ","x":0,"y":0,"w":6,"h":3}]}`))
	if len(got) != 1 || got[0].Name != x39+"y" {
		t.Errorf("place of an over-long name: %+v, want one named by its first 40 characters", got)
	}
}
