package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
)

// Hallen-Auslastung als Fläche (Ausbauplan O1): belegte m² geteilt durch die nutzbare
// Fläche, dieselbe Zahl wie in der Hallenansicht (occupancy in plan-core.js). Beide
// Seiten rechnen sie aus dem gespeicherten Grundriss; die Tabelle
// tests/fixtures/hall-area-cases.json hält sie gleich.

// catKeyRules ist catKey aus app.js (gleiche Reihenfolge, gleiche Muster).
var catKeyRules = []struct {
	re  *regexp.Regexp
	key string
}{
	{regexp.MustCompile(`motorr|moped|roller|bike`), "Motorrad"},
	{regexp.MustCompile(`wohnmobil|reisemobil|camper`), "Wohnmobil"},
	{regexp.MustCompile(`wohnwagen|caravan`), "Wohnwagen"},
	{regexp.MustCompile(`boot|jetski|trailer`), "Boot / Trailer"},
	{regexp.MustCompile(`traktor|schlepper|landmasch`), "Traktor"},
	{regexp.MustCompile(`ladewagen`), "Ladewagen"},
	{regexp.MustCompile(`rückewagen|rueckewagen|forst`), "Rückewagen"},
	{regexp.MustCompile(`kipper|mulde`), "Kipper"},
	{regexp.MustCompile(`anhäng|anhaeng|häng|haeng`), "Anhänger"},
	{regexp.MustCompile(`transport|sprinter|kasten|\bvan\b|bus`), "Transporter"},
}

// catDef ist CATDEF aus app.js: Standard-Grundfläche (Länge, Breite) je Typ.
var catDef = map[string][2]float64{
	"PKW": {4.5, 1.9}, "Motorrad": {2.2, 0.9}, "Transporter": {5.4, 2.1}, "Wohnmobil": {7.0, 2.3},
	"Wohnwagen": {6.0, 2.2}, "Anhänger": {4.0, 1.8}, "Boot / Trailer": {6.0, 2.3}, "Traktor": {4.6, 2.2},
	"Ladewagen": {8.0, 2.5}, "Rückewagen": {7.5, 2.4}, "Kipper": {6.5, 2.4},
}

// catFoot ist catFoot aus app.js.
func catFoot(typ string) [2]float64 {
	t := strings.ToLower(typ)
	for _, r := range catKeyRules {
		if r.re.MatchString(t) {
			return catDef[r.key]
		}
	}
	return catDef["PKW"]
}

// numericText is a string that spells a decimal number, as the new view reads it
// and the origin shift moves it (shiftableCoord).
var numericText = regexp.MustCompile(`^[-+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?$`)

// jsNum ist num() aus app.js für einen Wert aus dem Grundriss: eine Zahl gilt, ein
// Text, der eine Dezimalzahl schreibt ("10"), auch, null zählt wie dort als 0, alles
// andere (fehlt, sonstiger Text, Liste) nimmt den Ersatzwert.
func jsNum(raw []byte, fallback float64) float64 {
	s := strings.TrimSpace(string(raw))
	if s == "" {
		return fallback
	}
	if s == "null" {
		return 0
	}
	if strings.HasPrefix(s, `"`) {
		// Only U+0020 around the number, the rule of num() in plan-core.js and of the
		// shift's trim(): one definition, so every reader puts the spot at one place.
		var text string
		if json.Unmarshal([]byte(s), &text) != nil || !numericText.MatchString(strings.Trim(text, " ")) {
			return fallback
		}
		s = strings.Trim(text, " ")
	}
	var v float64
	if err := json.Unmarshal([]byte(s), &v); err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		v, err = strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			return fallback
		}
	}
	return v
}

// spotFootprint ist die Fläche, die der Planer für einen Platz zeichnet: Breite und
// Tiefe aus der Platzgeometrie, sonst die Maße des Gefährts, sonst der Typ-Standard
// (P.spots in app.js: num(g.w, s.length_m || catFoot(type)[0])).
func spotFootprint(geomW, geomH []byte, length, width *float64, typ string) float64 {
	foot := catFoot(typ)
	lw, ww := foot[0], foot[1]
	if length != nil && *length != 0 {
		lw = *length
	}
	if width != nil && *width != 0 {
		ww = *width
	}
	return jsNum(geomW, lw) * jsNum(geomH, ww)
}

// hallUsedArea summiert die Platzflächen je Halle, wie der Planer sie als „Belegt“
// zeigt: jeder Platz der Halle, auch einer, dessen Gefährt gerade fehlt.
func hallUsedArea(ctx context.Context, q pgx.Tx) (map[int64]float64, error) {
	rows, err := q.Query(ctx,
		`SELECT s.hall_id, s.geometry->'w', s.geometry->'h',
		        COALESCE(v.length_m, cat.default_length_m), COALESCE(v.width_m, cat.default_width_m),
		        COALESCE(cat.name, '')
		   FROM spots s
		   LEFT JOIN vehicles   v   ON v.spot_id = s.id
		   LEFT JOIN categories cat ON cat.id = v.category_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]float64{}
	for rows.Next() {
		var hall int64
		var gw, gh []byte
		var length, width *float64
		var typ string
		if err := rows.Scan(&hall, &gw, &gh, &length, &width, &typ); err != nil {
			return nil, err
		}
		out[hall] += spotFootprint(gw, gh, length, width, typ)
	}
	return out, rows.Err()
}

// hallBlock is an area of the layout nothing may stand in, or a piece of one: its
// corners and the upright box around them.
type hallBlock struct {
	quad           [][2]float64
	x0, y0, x1, y1 float64
}

func newHallBlock(quad [][2]float64) hallBlock {
	b := hallBlock{quad: quad, x0: math.Inf(1), y0: math.Inf(1), x1: math.Inf(-1), y1: math.Inf(-1)}
	for _, p := range quad {
		b.x0, b.x1 = math.Min(b.x0, p[0]), math.Max(b.x1, p[0])
		b.y0, b.y1 = math.Min(b.y0, p[1]), math.Max(b.y1, p[1])
	}
	return b
}

func (b hallBlock) apart(o hallBlock) bool {
	return b.x0 >= o.x1 || b.x1 <= o.x0 || b.y0 >= o.y1 || b.y1 <= o.y0
}

// hallMarkings are the kinds of areas a vehicle may stand in (ZONES in plan-core.js);
// every other kind blocks.
var hallMarkings = map[string]bool{"stell": true, "power": true}

// maxAreaBlocks: a layout with more blocks gets no usable area (BLOCK_LIMIT in
// plan-core.js). Every pair is compared, and no stored layout may stall the
// dashboard; a sum that counts overlaps twice would be a wrong figure.
const maxAreaBlocks = 200

// maxAreaWork: neither does one whose cutting looks at more than this many
// pieces and corners (WORK_LIMIT in plan-core.js). Blocks lying on each other fall into
// many pieces, and each piece is cut out of the whole outline, however long that is.
const maxAreaWork = 2000000

// hallNetArea is the usable area of a hall from its stored layout: the floor without
// the areas nothing may stand in, each only as far as it lies on the floor, and what
// two of them share once. nil for a hall whose layout names neither an outline nor an
// extent, and where no figure can be given: too many blocks, too much to
// cut, or sizes past what a float64 holds. Port of occupancy and coveredArea in plan-core.js.
func hallNetArea(geometry []byte) *float64 {
	var g map[string]json.RawMessage
	if json.Unmarshal(geometry, &g) != nil {
		return nil
	}
	var floor [][2]float64
	var pts [][]json.RawMessage
	if json.Unmarshal(g["floor"], &pts) == nil && len(pts) >= 3 {
		at := func(p []json.RawMessage, i int) float64 {
			if i >= len(p) {
				return 0
			}
			return round2(jsNum(p[i], 0))
		}
		for _, p := range pts {
			floor = append(floor, [2]float64{at(p, 0), at(p, 1)})
		}
	} else {
		if g["Wm"] == nil && g["Hm"] == nil {
			return nil
		}
		w, h := jsNum(g["Wm"], 14), jsNum(g["Hm"], 9)
		floor = [][2]float64{{0, 0}, {w, 0}, {w, h}, {0, h}}
	}
	var blocks []hallBlock
	var excl []json.RawMessage
	_ = json.Unmarshal(g["excl"], &excl)
	for _, raw := range excl {
		var e map[string]json.RawMessage
		if json.Unmarshal(raw, &e) != nil || e == nil {
			continue
		}
		var kind string
		_ = json.Unmarshal(e["kind"], &kind)
		if hallMarkings[kind] {
			continue
		}
		q := footprint{
			X: jsNum(e["x"], 0), Y: jsNum(e["y"], 0),
			W: math.Max(0.05, jsNum(e["w"], 1)), H: math.Max(0.05, jsNum(e["h"], 1)),
			Rot: jsNum(e["rot"], 0),
		}.quad()
		blocks = append(blocks, newHallBlock(q[:]))
	}
	if len(blocks) > maxAreaBlocks {
		return nil
	}
	covered, ok := coveredArea(floor, blocks)
	if !ok {
		return nil
	}
	net := math.Max(0, ringArea(floor)-covered)
	if !finite(net) || !finite(round2(net)) {
		return nil
	}
	return &net
}

// hallAreas keeps the last area of each hall with the hash of the layout it was worked
// out from: the dashboard asks with every load, the layout hardly ever changes. Requests
// at the same time share one calculation.
var hallAreas areaCache

type areaCache struct {
	mu   sync.Mutex
	last map[int64]*cachedArea
}

type cachedArea struct {
	layout [sha256.Size]byte
	once   sync.Once
	net    *float64
}

// of returns the usable area per hall. layouts names every hall there is; what is kept
// for any other goes.
func (c *areaCache) of(layouts map[int64][]byte) map[int64]*float64 {
	next := make(map[int64]*cachedArea, len(layouts))
	for id, layout := range layouts {
		next[id] = &cachedArea{layout: sha256.Sum256(layout)}
	}
	c.mu.Lock()
	for id, a := range next {
		if old := c.last[id]; old != nil && old.layout == a.layout {
			next[id] = old
		}
	}
	c.last = next // replaced, never written to: a reader may still hold the old one
	c.mu.Unlock()
	out := make(map[int64]*float64, len(layouts))
	for id, a := range next {
		a.once.Do(func() { a.net = hallNetArea(layouts[id]) })
		out[id] = a.net
	}
	return out
}

// finite: JSON has no infinity and no NaN; one such figure fails a whole answer.
func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func ringArea(pts [][2]float64) float64 {
	a := 0.0
	for i := range pts {
		p, q := pts[i], pts[(i+1)%len(pts)]
		a += p[0]*q[1] - q[0]*p[1]
	}
	return math.Abs(a / 2)
}

// halfPlane keeps the part of a polygon where side >= 0, side being the line through
// a and b (sign -1: its other side). work counts the corners looked at.
func halfPlane(poly [][2]float64, a, b [2]float64, sign float64, work *int) [][2]float64 {
	*work += len(poly)
	f := func(p [2]float64) float64 {
		return sign * ((b[0]-a[0])*(p[1]-a[1]) - (b[1]-a[1])*(p[0]-a[0]))
	}
	var out [][2]float64
	for j := range poly {
		p, q := poly[j], poly[(j+1)%len(poly)]
		fp, fq := f(p), f(q)
		if fp >= 0 {
			out = append(out, p)
		}
		if (fp > 0 && fq < 0) || (fp < 0 && fq > 0) {
			t := fp / (fp - fq)
			out = append(out, [2]float64{p[0] + (q[0]-p[0])*t, p[1] + (q[1]-p[1])*t})
		}
	}
	return out
}

// coveredArea is the floor area the blocks cover; false past maxAreaWork.
func coveredArea(floor [][2]float64, blocks []hallBlock) (float64, bool) {
	sum, work := 0.0, 0
	for i, z := range blocks {
		parts := []hallBlock{z}
		for n := 0; n < i && len(parts) > 0; n++ {
			o := blocks[n]
			if o.apart(z) {
				continue
			}
			var next []hallBlock
			for _, piece := range parts {
				work++
				if o.apart(piece) {
					next = append(next, piece)
					continue
				}
				part := piece.quad
				// What lies outside o, side by side.
				for s := range o.quad {
					a, b := o.quad[s], o.quad[(s+1)%len(o.quad)]
					if past := halfPlane(part, a, b, -1, &work); len(past) >= 3 && ringArea(past) > 1e-9 {
						next = append(next, newHallBlock(past))
					}
					if part = halfPlane(part, a, b, 1, &work); len(part) < 3 {
						break
					}
				}
				if work > maxAreaWork {
					return 0, false
				}
			}
			parts = next
		}
		for _, piece := range parts {
			on, part := floor, piece.quad
			for s := range part {
				on = halfPlane(on, part[s], part[(s+1)%len(part)], 1, &work)
			}
			sum += ringArea(on)
			if work > maxAreaWork {
				return 0, false
			}
		}
	}
	return sum, true
}

// minParkArea: darunter gilt eine Halle als ohne nutzbare Fläche.
const minParkArea = 0.3

// maxAreaPct: darüber (und unter 0) stimmen die gespeicherten Maße nicht, dann lieber
// keine Zahl.
const maxAreaPct = 1e6

// areaPct ist die Auslastung in ganzen Prozent, nil ohne nutzbare Fläche.
func areaPct(used float64, park *float64) *int {
	if park == nil || *park < minParkArea {
		return nil
	}
	pct := math.Round(used / *park * 100)
	if !(pct >= 0 && pct <= maxAreaPct) { // auch NaN
		return nil
	}
	p := int(pct)
	return &p
}

// SetHallParkArea: PUT /api/halls/{id}/park-area — der Planer meldet seine nutzbare
// Fläche, wenn der gespeicherte Wert fehlt oder abweicht (Hallen, die vor O1
// gezeichnet wurden). Geschrieben wird nur dieser eine Schlüssel im Grundriss: ein
// Bearbeiter, der die Halle nur öffnet, überschreibt so nie die Wände eines anderen.
func (h *Handler) SetHallParkArea(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var in struct {
		ParkM2 *float64 `json:"park_m2"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if in.ParkM2 == nil || math.IsNaN(*in.ParkM2) || math.IsInf(*in.ParkM2, 0) || *in.ParkM2 < 0 || *in.ParkM2 > 1e6 {
		writeError(w, http.StatusBadRequest, "park_m2 muss zwischen 0 und 1000000 liegen")
		return
	}
	v := math.Round(*in.ParkM2*100) / 100
	var prev *float64
	err := h.Pool.QueryRow(r.Context(),
		`WITH prev AS (SELECT CASE WHEN jsonb_typeof(geometry->'park') = 'number' THEN (geometry->>'park')::float8 END AS park
		                 FROM halls WHERE id = $1)
		 UPDATE halls SET geometry = jsonb_set(geometry, '{park}', to_jsonb($2::float8))
		  WHERE id = $1 AND jsonb_typeof(geometry) = 'object'
		 RETURNING (SELECT park FROM prev)`, id, v).Scan(&prev)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "hall not found")
		return
	}
	if err != nil {
		serverError(w, r, "could not store park area", err)
		return
	}
	if prev == nil || math.Abs(*prev-v) >= 0.005 {
		h.auditChange(r, "update", "hall", id, "Parkfläche aus dem Planer: "+parkLabel(&v),
			diffFields(map[string]any{"geometry": parkLabel(prev)}, map[string]any{"geometry": parkLabel(&v)}))
	}
	writeJSON(w, http.StatusOK, map[string]any{"park_m2": v})
}

func parkLabel(v *float64) string {
	if v == nil {
		return "Parkfläche offen"
	}
	return "Parkfläche " + strings.Replace(strconv.FormatFloat(*v, 'f', 1, 64), ".", ",", 1) + " m²"
}
