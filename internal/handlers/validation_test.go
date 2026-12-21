package handlers

import (
	"strings"
	"testing"
)

// TestLengthPredicates pins each input-length cap at its boundary and documents
// that counting is by BYTE, not code point.
func TestLengthPredicates(t *testing.T) {
	rep := func(n int) string { return strings.Repeat("a", n) }

	cases := []struct {
		name string
		fn   func(string) bool
		in   string
		want bool
	}{
		// username: non-empty, 1..maxUsernameLen
		{"username empty", validUsernameLength, "", false},
		{"username 1", validUsernameLength, "a", true},
		{"username max", validUsernameLength, rep(maxUsernameLen), true},
		{"username max+1", validUsernameLength, rep(maxUsernameLen + 1), false},

		// name/label: 0..maxNameLen (empty allowed; required-ness checked elsewhere)
		{"name empty", validNameLength, "", true},
		{"name max", validNameLength, rep(maxNameLen), true},
		{"name max+1", validNameLength, rep(maxNameLen + 1), false},

		{"email max", validEmailLength, rep(maxEmailLen), true},
		{"email max+1", validEmailLength, rep(maxEmailLen + 1), false},

		{"note max", validNoteLength, rep(maxNoteLen), true},
		{"note max+1", validNoteLength, rep(maxNoteLen + 1), false},

		{"phone max", validPhoneLength, rep(maxPhoneLen), true},
		{"phone max+1", validPhoneLength, rep(maxPhoneLen + 1), false},

		{"address max", validAddressLength, rep(maxAddressLen), true},
		{"address max+1", validAddressLength, rep(maxAddressLen + 1), false},

		// TOTP code: non-empty, 1..maxTOTPCodeLen
		{"totp empty", validTOTPCodeLength, "", false},
		{"totp max", validTOTPCodeLength, rep(maxTOTPCodeLen), true},
		{"totp max+1", validTOTPCodeLength, rep(maxTOTPCodeLen + 1), false},

		// password: minPasswordLen..maxPasswordLen
		{"password min-1", validPasswordLength, rep(minPasswordLen - 1), false},
		{"password min", validPasswordLength, rep(minPasswordLen), true},
		{"password max", validPasswordLength, rep(maxPasswordLen), true},
		{"password max+1", validPasswordLength, rep(maxPasswordLen + 1), false},

		// date: 0..maxDateLen
		{"date empty", validDateLength, "", true},
		{"date max", validDateLength, rep(maxDateLen), true},
		{"date max+1", validDateLength, rep(maxDateLen + 1), false},

		// numeric query parameter: 0..maxNumericParamLen
		{"numeric parameter empty", validNumericParamLength, "", true},
		{"numeric parameter max", validNumericParamLength, rep(maxNumericParamLen), true},
		{"numeric parameter max+1", validNumericParamLength, rep(maxNumericParamLen + 1), false},

		// session handle: 0..maxSessionHandleLen
		// Required-ness is checked by routing/database lookup.
		{"session handle empty", validSessionHandleLength, "", true},
		{"session handle max", validSessionHandleLength, rep(maxSessionHandleLen), true},
		{"session handle max+1", validSessionHandleLength, rep(maxSessionHandleLen + 1), false},

		// search query: 0..maxSearchQueryLen
		{"search query empty", validSearchQueryLength, "", true},
		{"search query max", validSearchQueryLength, rep(maxSearchQueryLen), true},
		{"search query max+1", validSearchQueryLength, rep(maxSearchQueryLen + 1), false},

		// cron: 0..maxCronLen
		{"cron empty", validCronLength, "", true},
		{"cron short", validCronLength, "0 0 * * *", true},
		{"cron max", validCronLength, rep(maxCronLen), true},
		{"cron max+1", validCronLength, rep(maxCronLen + 1), false},

		// backup key: 0..maxBackupKeyLen
		{"backup key empty", validBackupKeyLength, "", true},
		{"backup key short", validBackupKeyLength, "my-secret-key", true},
		{"backup key max", validBackupKeyLength, rep(maxBackupKeyLen), true},
		{"backup key max+1", validBackupKeyLength, rep(maxBackupKeyLen + 1), false},
	}
	for _, tc := range cases {
		if got := tc.fn(tc.in); got != tc.want {
			t.Errorf("%s: got %v, want %v (len=%d)", tc.name, got, tc.want, len(tc.in))
		}
	}

	// Counting is by byte, not code point: maxNameLen multi-byte runes exceed the
	// byte cap even though they are only maxNameLen characters. This is intentional
	// (bcrypt/storage/rate-limiter are byte-denominated).
	umlauts := strings.Repeat("ä", maxNameLen) // maxNameLen runes, 2*maxNameLen bytes
	if validNameLength(umlauts) {
		t.Errorf("expected %d-rune (%d-byte) umlaut string to exceed the byte cap", maxNameLen, len(umlauts))
	}
}

// TestValidEmailSyntax pins the syntax half of validEmail (finding SEC-81). Length
// alone used to pass, so a typo'd address reached mail.cleanAddrs, was dropped there,
// and only surfaced as a confusing 502 when a reminder was sent.
func TestValidEmailSyntax(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"", true},                // optional field
		{"max@example.com", true}, // plain address
		{"a.b+tag@sub.example.co.uk", true},
		{"not-an-email", false}, // the typo case
		{"max@", false},
		{"@example.com", false},
		{"max example.com", false},
		{"Max <max@example.com>", false}, // display-name form is not a bare address
		{"max@example.com, other@x.com", false},
	}
	for _, tc := range cases {
		if got := validEmail(tc.in); got != tc.want {
			t.Errorf("validEmail(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
	// Length still applies on top of syntax.
	long := strings.Repeat("a", maxEmailLen) + "@example.com"
	if validEmail(long) {
		t.Errorf("validEmail should reject an over-long address (len=%d)", len(long))
	}
}

// TestWallBudget pins the wall budget of a hall layout: the hall view compares every
// pair of walls in the browser, so their number is capped (maxHallWalls, the same as
// plan-core.js WALL_LIMIT), counted by the exact keys the browser reads.
func TestWallBudget(t *testing.T) {
	walls := func(nodes, edges int, extra string) []byte {
		var b strings.Builder
		b.WriteString(`{"floor":[[0,0],[1,0],[1,1]],"walls":{"nodes":[`)
		for i := 0; i < nodes; i++ {
			if i > 0 {
				b.WriteString(",")
			}
			b.WriteString(`{"x":0,"y":0}`)
		}
		b.WriteString(`],"edges":[`)
		for i := 0; i < edges; i++ {
			if i > 0 {
				b.WriteString(",")
			}
			b.WriteString(`{"a":0,"b":1}`)
		}
		b.WriteString(`]` + extra + `}}`)
		return []byte(b.String())
	}
	cases := []struct {
		name   string
		in     []byte
		stored [][]byte
		want   bool
	}{
		{"no walls", []byte(`{"floor":[[0,0],[1,0],[1,1]]}`), nil, true},
		{"empty", []byte(`{}`), nil, true},
		{"at the edge budget", walls(2, maxHallWalls, ""), nil, true},
		{"one edge over", walls(2, maxHallWalls+1, ""), nil, false},
		{"at the node budget", walls(2*maxHallWalls, 3, ""), nil, true},
		{"one node over", walls(2*maxHallWalls+1, 3, ""), nil, false},
		{"walls not an object count as none", []byte(`{"walls":"x"}`), nil, true},
		// encoding/json would let "Edges" replace "edges"; the browser reads "edges".
		{"a differently cased alias does not hide the edges", walls(2, maxHallWalls+1, `,"Edges":[]`), nil, false},
		{"a differently cased walls key is not read", []byte(`{"Walls":{"edges":[]},"walls":` + string(walls(2, maxHallWalls+1, ""))[len(`{"floor":[[0,0],[1,0],[1,1]],"walls":`):]), nil, false},
		// A hall stored over the budget keeps saving what adds no walls.
		{"over, but no more than stored", walls(2, maxHallWalls+5, ""), [][]byte{walls(2, maxHallWalls+5, "")}, true},
		{"over, and more than stored", walls(2, maxHallWalls+6, ""), [][]byte{walls(2, maxHallWalls+5, "")}, false},
		{"over, no more than the draft", walls(2, maxHallWalls+5, ""), [][]byte{nil, walls(3, maxHallWalls+9, "")}, true},
	}
	for _, c := range cases {
		if got := wallBudgetAllows(c.in, c.stored...); got != c.want {
			t.Errorf("%s: allows=%v, want %v", c.name, got, c.want)
		}
	}
}
