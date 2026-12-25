package handlers

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Zahlen und Standardmaße aus einem gespeicherten Grundriss, so gelesen wie im Browser.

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
