package handlers

import netmail "net/mail"

// Input length policy — the single source of truth for how much user-supplied
// text each endpoint accepts. Caps are enforced up front to protect against
// resource exhaustion (DoS) and database bloat, and to keep passwords within
// bcrypt's 72-byte limit (x/crypto rejects longer inputs outright).
//
// Counting is in BYTES (len), not code points: the policy is byte-denominated
// (bcrypt, storage, rate-limiter keys), and keeping every field on the same
// unit avoids a mixed len()/RuneCountInString foot-gun. Limits are generous
// enough that the extra strictness for multi-byte input (e.g. umlauts) is
// immaterial in practice.
//
// Over-length errors follow one convention: "<field> is too long" (English, to
// match the API-wide error strings). Callers emit it via writeError or by
// returning the message string, per each handler's existing style.
const (
	maxUsernameLen = 100
	maxNameLen     = 100
	maxEmailLen    = 255
	maxNoteLen     = 2000
	maxPhoneLen    = 50
	maxAddressLen  = 500
	maxTOTPCodeLen = 20
	minPasswordLen = 8
	maxPasswordLen = 72
	// Date strings are YYYY-MM-DD (10 chars); 20 leaves headroom while capping an
	// over-long payload before time.Parse.
	maxDateLen = 20
	// Numeric query parameters fit in 20 decimal digits before integer parsing.
	maxNumericParamLen = 20
	// Session handles are the eight-character token prefixes exposed by ListSessions.
	maxSessionHandleLen = 8
	// Cron/backup-key caps bound cron parsing and key-derivation input —
	// defense-in-depth behind the request body limit.
	maxCronLen        = 100
	maxBackupKeyLen   = 100
	maxSearchQueryLen = 500
	// maxGeometryLen caps the opaque planner geometry JSON stored per hall/spot.
	// The request body is already bounded to 1 MiB by decodeJSON; this keeps a
	// single geometry blob well under that and bounds stored row size.
	maxGeometryLen = 256 * 1024
	// maxHallWalls caps the walls of one hall layout. The hall view splits walls
	// where they meet or cross by comparing every pair of them in the browser of
	// everyone who opens the hall, so their number, not only the bytes, needs a
	// bound. web/static/js/plan-core.js WALL_LIMIT is the same number.
	maxHallWalls = 1000
)

// validSearchQueryLength reports whether s is within the search query length cap.
func validSearchQueryLength(s string) bool {
	return len(s) <= maxSearchQueryLen
}

// validDateLength reports whether s is within the date length cap (checked before
// time.Parse so an over-long date string is rejected early).
func validDateLength(s string) bool {
	return len(s) <= maxDateLen
}

// validNumericParamLength bounds decimal query parameters before integer parsing.
func validNumericParamLength(s string) bool {
	return len(s) <= maxNumericParamLen
}

// validSessionHandleLength bounds the token prefix exposed by ListSessions.
func validSessionHandleLength(s string) bool {
	return len(s) <= maxSessionHandleLen
}

// validCronLength reports whether s is within the cron expression length cap.
func validCronLength(s string) bool {
	return len(s) <= maxCronLen
}

// validBackupKeyLength reports whether s is within the backup key length cap.
func validBackupKeyLength(s string) bool {
	return len(s) <= maxBackupKeyLen
}

// validUsernameLength reports whether s is a non-empty username within the
// length cap. Bounding it protects the rate limiter (which keys on the
// username) from memory pressure via over-long keys.
func validUsernameLength(s string) bool {
	return len(s) > 0 && len(s) <= maxUsernameLen
}

// validNameLength reports whether s is within the name/label length cap.
func validNameLength(s string) bool {
	return len(s) <= maxNameLen
}

// validEmailLength reports whether s is within the email length cap. Pure length
// predicate — syntax is validEmail's job.
func validEmailLength(s string) bool {
	return len(s) <= maxEmailLen
}

// validEmail reports whether s is an acceptable address for a person or user:
// within the length cap and, when non-empty, parseable as a bare RFC 5322 address.
// Only the length was checked before, so a typo'd value survived to mail.cleanAddrs,
// was silently dropped there, and surfaced as a confusing 502 at send time
// (finding SEC-81). Empty stays valid: the address is optional on both entities.
// The display-name form ("Max <a@b.c>") is rejected on purpose — these fields hold a
// bare address, and storing the long form would differ from what cleanAddrs sends.
func validEmail(s string) bool {
	if !validEmailLength(s) {
		return false
	}
	if s == "" {
		return true
	}
	addr, err := netmail.ParseAddress(s)
	return err == nil && addr.Address == s
}

// validNoteLength reports whether s is within the note length cap.
func validNoteLength(s string) bool {
	return len(s) <= maxNoteLen
}

// validPhoneLength reports whether s is within the phone length cap.
func validPhoneLength(s string) bool {
	return len(s) <= maxPhoneLen
}

// validAddressLength reports whether s is within the address length cap.
func validAddressLength(s string) bool {
	return len(s) <= maxAddressLen
}

// validTOTPCodeLength reports whether s is a non-empty TOTP code within the
// length cap.
func validTOTPCodeLength(s string) bool {
	return len(s) > 0 && len(s) <= maxTOTPCodeLen
}

// validPasswordLength reports whether pw satisfies the length policy (between
// minPasswordLen and maxPasswordLen bytes).
func validPasswordLength(pw string) bool {
	return len(pw) >= minPasswordLen && len(pw) <= maxPasswordLen
}
