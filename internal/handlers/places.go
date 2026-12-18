package handlers

import (
	"encoding/json"
	"errors"
	"html"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
)

// A numbered place is a Stellplatz zone of the hall layout that carries a name
// (geometry.excl[] with kind "stell" and "name"). Places are optional per hall:
// a vehicle stands on the place its center lies in, or on none.

type hallPlace struct {
	Name          string
	X, Y, W, H, R float64
}

// hallPlaces reads the named places out of a hall geometry, in the order of the
// layout. The geometry belongs to the frontend, so a place gets the position and
// size the plan draws it with (parseLayout in plan-core.js): a missing or
// unreadable x, y or rot is 0, a missing or unreadable w or h is 1 m, and no side
// is shorter than 5 cm. Otherwise the plan would offer a sign for a place the
// server does not know. Each entry is decoded on its own, so one that is no
// object does not take the places next to it along.
func hallPlaces(geometry []byte) []hallPlace {
	var g struct {
		Excl []json.RawMessage `json:"excl"`
	}
	if json.Unmarshal(geometry, &g) != nil {
		return nil
	}
	var out []hallPlace
	for _, raw := range g.Excl {
		var e map[string]json.RawMessage
		if json.Unmarshal(raw, &e) != nil {
			continue
		}
		// A kind or name that is no text is none, as in the plan.
		var kind, name string
		if json.Unmarshal(e["kind"], &kind) != nil || kind != "stell" || json.Unmarshal(e["name"], &name) != nil {
			continue
		}
		if name = placeID(name); name == "" {
			continue
		}
		out = append(out, hallPlace{
			Name: name,
			X:    jsNum(e["x"], 0), Y: jsNum(e["y"], 0),
			W: math.Max(0.05, jsNum(e["w"], 1)), H: math.Max(0.05, jsNum(e["h"], 1)),
			R: jsNum(e["rot"], 0),
		})
	}
	return out
}

// maxPlaceNameUnits is the length the plan cuts a zone name to (parseLayout in
// plan-core.js: name.trim().slice(0, 40)).
const maxPlaceNameUnits = 40

// placeID is the name a place goes by everywhere: on its sign, in the "platz"
// link, on vehicle labels and in the plan. The layout is stored as the frontend
// sent it, with a name of any length, and the plan cuts it on reading; the server
// cuts it the same way, or it would not know the place the plan links to.
//
// As in the plan (placeId in plan-core.js): trimmed first, then cut to 40
// characters counted as code points, then trimmed again, so the identifier
// never ends in a blank that a link or a typed value would lose.
func placeID(name string) string {
	name = strings.TrimFunc(name, jsSpace)
	n := 0
	for i := range name {
		if n == maxPlaceNameUnits {
			return strings.TrimFunc(name[:i], jsSpace)
		}
		n++
	}
	return name
}

// jsSpace reports what String.prototype.trim removes: unicode.IsSpace without
// U+0085, with the byte order mark.
func jsSpace(r rune) bool {
	return r == 0xFEFF || (r != 0x85 && unicode.IsSpace(r))
}

// sortedPlaces is a copy ordered by name, for the sheet of signs. Matching a
// vehicle to its place must not use it: where two places overlap, the plan takes
// the first one of the layout.
func sortedPlaces(places []hallPlace) []hallPlace {
	out := append([]hallPlace(nil), places...)
	sort.SliceStable(out, func(i, j int) bool { return naturalLess(out[i].Name, out[j].Name) })
	return out
}

// contains reports whether the point lies in the place (a rectangle turned about its center).
func (p hallPlace) contains(x, y float64) bool {
	cx, cy := p.X+p.W/2, p.Y+p.H/2
	r := -p.R * math.Pi / 180
	dx, dy := x-cx, y-cy
	lx := dx*math.Cos(r) - dy*math.Sin(r)
	ly := dx*math.Sin(r) + dy*math.Cos(r)
	return math.Abs(lx) <= p.W/2+1e-9 && math.Abs(ly) <= p.H/2+1e-9
}

// placeNameFor is the name of the place a spot stands on, or "" when the hall has
// no places or the spot stands outside all of them. length, width and typ are
// those of the vehicle on the spot: the plan draws a spot geometry without a size
// with them, and the place is the one under the center of what the plan draws.
func placeNameFor(hallGeometry, spotGeometry []byte, length, width *float64, typ string) string {
	return placeNameIn(hallPlaces(hallGeometry), spotGeometry, length, width, typ)
}

// placeNameIn is placeNameFor for places already read (in layout order), so a
// sheet with many vehicles parses the hall once.
func placeNameIn(places []hallPlace, spotGeometry []byte, length, width *float64, typ string) string {
	if len(places) == 0 {
		return ""
	}
	f := spotFootprintOf(spotGeometry, length, width, typ)
	cx, cy := f.X+f.W/2, f.Y+f.H/2
	for _, p := range places {
		if p.contains(cx, cy) {
			return p.Name
		}
	}
	return ""
}

// naturalLess orders "A2" before "A10": runs of digits compare as numbers.
func naturalLess(a, b string) bool {
	ra, rb := []rune(strings.ToLower(a)), []rune(strings.ToLower(b))
	i, j := 0, 0
	for i < len(ra) && j < len(rb) {
		if unicode.IsDigit(ra[i]) && unicode.IsDigit(rb[j]) {
			si, sj := i, j
			for i < len(ra) && unicode.IsDigit(ra[i]) {
				i++
			}
			for j < len(rb) && unicode.IsDigit(rb[j]) {
				j++
			}
			na, _ := strconv.ParseUint(string(ra[si:i]), 10, 64)
			nb, _ := strconv.ParseUint(string(rb[sj:j]), 10, 64)
			if na != nb {
				return na < nb
			}
			continue
		}
		if ra[i] != rb[j] {
			return ra[i] < rb[j]
		}
		i++
		j++
	}
	return len(ra)-i < len(rb)-j
}

// placeLink is the address a place sign's QR opens: the hall with that place shown.
// It names no view: a link with "platz" opens the Hallenansicht for that one
// visit, and scanning a sign does not change the view the browser has stored.
func (h *Handler) placeLink(r *http.Request, hallID int64, name string) string {
	base := strings.TrimRight(h.PublicBaseURL, "/")
	if base == "" {
		scheme := "http"
		if h.Auth != nil && h.Auth.RequestIsHTTPS(r) {
			scheme = "https"
		}
		base = scheme + "://" + r.Host
	}
	return base + "/#/hall/" + strconv.FormatInt(hallID, 10) + "?platz=" + url.QueryEscape(name)
}

func fmtMetres(v float64) string {
	return strings.Replace(strconv.FormatFloat(math.Round(v*10)/10, 'f', 1, 64), ".", ",", 1)
}

// maxPlaceLabels bounds one sheet of place signs. Each card costs a QR image, and
// every signed-in role may ask for the sheet. The names are bounded by placeID.
const maxPlaceLabels = 500

// HallPlaceLabels serves printable signs for the numbered places of a hall, one
// per place or only the one named by ?platz=: GET /api/halls/{id}/place-labels.
// The QR opens the hall with that place highlighted. Same tight CSP as the
// vehicle labels, every field HTML-escaped.
func (h *Handler) HallPlaceLabels(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var hallName string
	var geom []byte
	if err := h.Pool.QueryRow(r.Context(), `SELECT name, geometry FROM halls WHERE id=$1`, id).Scan(&hallName, &geom); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "hall not found")
			return
		}
		serverError(w, r, "query failed", err)
		return
	}
	// The plan sends the identifier as it is, which may end in a blank (placeID).
	// A name typed by hand, or the full stored name of an over-long place, finds
	// its place as well.
	only := r.URL.Query().Get("platz")
	onlyID := placeID(only)
	var cards strings.Builder
	n := 0
	for _, p := range sortedPlaces(hallPlaces(geom)) {
		if onlyID != "" && p.Name != only && p.Name != onlyID {
			continue
		}
		if n >= maxPlaceLabels {
			break
		}
		// A name the QR cannot hold costs its own card, not the sheet.
		qrURI, err := qrDataURI(h.placeLink(r, id, p.Name), 260)
		if err != nil {
			continue
		}
		long, short := math.Max(p.W, p.H), math.Min(p.W, p.H)
		cards.WriteString(labelCard("Platz "+html.EscapeString(p.Name), "", html.EscapeString(hallName),
			fmtMetres(long)+" × "+fmtMetres(short)+" m", qrURI))
		n++
	}
	if n == 0 {
		writeError(w, http.StatusNotFound, "no such place")
		return
	}
	setLabelHeaders(w)
	_, _ = w.Write([]byte(renderLabelSheet(html.EscapeString(hallName), n, cards.String()))) // #nosec G705 -- inputs HTML-escaped above
}
