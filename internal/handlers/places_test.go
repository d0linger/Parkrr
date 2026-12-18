package handlers

import (
	"net/http"
	"net/http/httptest"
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
	if got := placeNameFor(overlap, []byte(`{"x":3,"y":0.5,"w":2,"h":2}`)); got != "B2" {
		t.Errorf("place in an overlap: %q, want B2 (first in the layout)", got)
	}
	if got := placeNameFor(overlap, []byte(`{"x":7,"y":0.5,"w":1,"h":2}`)); got != "A2" {
		t.Errorf("place outside the overlap: %q, want A2", got)
	}
	cases := map[string]string{
		`{"x":0.5,"y":0.5,"w":5,"h":2,"rot":0}`: "A10",
		// A2 is turned by 90°: it covers x 11.5–14.5, y −1.5–4.5.
		`{"x":11,"y":2,"w":4,"h":2}`:   "A2",
		`{"x":15,"y":0,"w":2,"h":2}`:   "",
		`{"x":21,"y":0.5,"w":4,"h":2}`: "",
		`{"x":1}`:                      "",
	}
	for spot, want := range cases {
		if got := placeNameFor(hall, []byte(spot)); got != want {
			t.Errorf("place of %s: %q, want %q", spot, got, want)
		}
	}
	if placeNameFor([]byte(`{}`), []byte(`{"x":0,"y":0,"w":1,"h":1}`)) != "" {
		t.Error("a hall without places must not name one")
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
	if c := get(hall, "?platz=Z9").Code; c != http.StatusNotFound {
		t.Fatalf("unknown place: %d, want 404", c)
	}
	// A name too long for a sign is left out; the other signs still print.
	long := testHall(t, h, garage, "Lang", `{"excl":[
		{"kind":"stell","name":"`+strings.Repeat("x", maxPlaceNameRunes+1)+`","x":0,"y":0,"w":6,"h":3},
		{"kind":"stell","name":"C1","x":8,"y":0,"w":6,"h":3}]}`)
	if w := get(long, ""); w.Code != http.StatusOK || strings.Count(w.Body.String(), `class="label"`) != 1 {
		t.Fatalf("over-long name: %d, %d cards, want 200 and 1", w.Code, strings.Count(w.Body.String(), `class="label"`))
	}
	empty := testHall(t, h, garage, "Leer", `{}`)
	if c := get(empty, "").Code; c != http.StatusNotFound {
		t.Fatalf("hall without places: %d, want 404", c)
	}
}
