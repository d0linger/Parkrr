// Package handlers implements the JSON API and cost logic for Parkrr.
package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"mime"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/singleflight"

	"github.com/preining/parkrr/internal/backup"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/mail"
	"github.com/preining/parkrr/internal/restorectl"
	"github.com/preining/parkrr/internal/usermsg"
)

// Handler holds shared dependencies for all HTTP handlers.
type Handler struct {
	Pool *pgxpool.Pool

	// Now returns the wall clock for all billing/period math; tests pin it to make
	// date-boundary cases (month end, leap day, year roll) deterministic (finding
	// FIN-12: the 2026-08-31 bug was latent because the suite could only ever run
	// against the real date). Nil means time.Now.
	Now func() time.Time

	// CheckBreachedPasswords enables the HIBP k-anonymity check on new passwords.
	CheckBreachedPasswords bool
	// FailClosedOnBreach rejects a new password when the HIBP check can't run
	// (default false = fail open, allowing the change).
	FailClosedOnBreach bool
	// PasskeyOnly schaltet den Passwort-Login ab (Hundert 42): Anmeldung nur noch
	// per Passkey. Opt-in über PARKRR_PASSKEY_ONLY; die Konfiguration verweigert
	// den Start, wenn dabei kein WebAuthn eingerichtet ist — sonst käme niemand
	// mehr hinein.
	PasskeyOnly bool
	// BootstrapAdminUsername is PARKRR_ADMIN_USERNAME. That account is re-promoted
	// (or re-created) on every start, so the user handlers refuse to demote,
	// rename or delete it instead of accepting a change a restart would undo.
	BootstrapAdminUsername string
	// OutboxKick weckt den Versandlauf der Mail-Warteschlange (Ausbau 36) sofort,
	// statt bis zum nächsten Takt zu warten. Nil: kein Lauf angeschlossen (Tests).
	OutboxKick chan struct{}
	// TaxWritesEnabled is configured once before serving requests. Its zero value
	// keeps the optional tax ledger read-only without disabling ordinary payments.
	TaxWritesEnabled bool
	// TaxExportMaxReceiptBytes is frozen before serving; zero uses the safe default.
	TaxExportMaxReceiptBytes int64
	// BackupKey (if set) enables the encrypted-backup endpoint; DatabaseURL is
	// the connection string handed to pg_dump; BackupDir holds scheduled backups.
	BackupKey   string
	DatabaseURL string
	BackupDir   string
	S3          backup.S3Config
	// Restore coordinates opt-in browser restores with the process lifecycle.
	// Nil or disabled keeps the compatibility routes fail-closed.
	Restore    *restorectl.Controller
	hibpClient *http.Client
	// Mail sends transactional e-mail (payment reminders). Defaults to a disabled
	// sender when SMTP is not configured, so it is never nil.
	Mail mail.Sender
	// PublicBaseURL is the externally reachable base (e.g. https://parkrr.example.com),
	// used to build links in outgoing e-mail. Empty falls back to a relative hint.
	PublicBaseURL string
	// Readiness contains non-secret runtime facts for the admin checklist.
	Readiness ReadinessConfig
	// Auth is the session manager, used here only for RequestIsHTTPS so scheme
	// detection (e.g. in the QR label) honors the trusted-proxy CIDR gate. May be
	// nil in tests that construct a bare Handler.
	Auth *auth.Manager

	// Overview is expensive billing math over the complete operational data set.
	// A database revision trigger makes this cache commit-aware across replicas;
	// singleflight coalesces simultaneous misses without serving stale results.
	overviewMu            sync.RWMutex
	overviewCacheRevision int64
	overviewCache         map[int]overviewCachedResponse
	overviewGroup         singleflight.Group
}

// New constructs a Handler.
func New(pool *pgxpool.Pool) *Handler {
	return &Handler{
		Pool:          pool,
		hibpClient:    &http.Client{Timeout: 5 * time.Second},
		Mail:          mail.New(mail.Config{}), // disabled until configured
		overviewCache: make(map[int]overviewCachedResponse),
	}
}

// Input length policy (constants + valid*Length helpers) lives in validation.go.

// breachResult is the outcome of a new-password breach check.
type breachResult int

const (
	breachOK          breachResult = iota // safe (or the check is disabled / failed open)
	breachFound                           // the password appears in a known breach
	breachUnavailable                     // the check couldn't run and policy is fail-closed
)

// checkPasswordBreach classifies a new password. If the check is disabled the
// password is allowed. If the HIBP API is unreachable the outcome follows
// FailClosedOnBreach: fail open by default (a change isn't held hostage to a
// third-party service) or report "unavailable" when set to fail closed. The
// failure is logged either way.
func (h *Handler) checkPasswordBreach(ctx context.Context, password string) breachResult {
	if !h.CheckBreachedPasswords {
		return breachOK
	}
	n, err := auth.BreachedPasswordCount(ctx, h.hibpClient, password)
	if err != nil {
		if h.FailClosedOnBreach {
			slog.Warn("breached-password check unavailable, rejecting (fail-closed)", "err", err)
			return breachUnavailable
		}
		slog.Warn("breached-password check unavailable, allowing (fail-open)", "err", err)
		return breachOK
	}
	if n > 0 {
		return breachFound
	}
	return breachOK
}

// rejectBreachedPassword runs the breach check and, if the password must be
// rejected, writes the appropriate response and returns true (so the caller
// returns). A confirmed breach is a 400 with a clear message; an unavailable
// check under a fail-closed policy is a 503 (try again) — never mislabelled as
// a known breach.
func (h *Handler) rejectBreachedPassword(w http.ResponseWriter, r *http.Request, password string) bool {
	switch h.checkPasswordBreach(r.Context(), password) {
	case breachFound:
		writeError(w, http.StatusBadRequest, "Dieses Passwort ist in einem bekannten Datenleck aufgetaucht – bitte ein anderes wählen")
		return true
	case breachUnavailable:
		writeError(w, http.StatusServiceUnavailable, "Passwort konnte nicht gegen die Datenleck-Datenbank geprüft werden – bitte gleich erneut versuchen")
		return true
	default:
		return false
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	// Authenticated JSON (persons, payments, sessions, audit, portal balances) must
	// not linger in a browser cache or be cached by a misconfigured intermediary.
	// Default to no-store, but leave any caching policy a handler already chose for
	// this response intact (finding SEC-04).
	if w.Header().Get("Cache-Control") == "" {
		w.Header().Set("Cache-Control", "no-store")
	}
	w.WriteHeader(status)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}

// now returns the handler clock (see Handler.Now); production uses the real time.
func (h *Handler) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

// writeError answers with msg in German (usermsg), so callers name the failure in English.
func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": usermsg.German(msg)})
}

// writeMultipartError beantwortet einen ParseMultipartForm-Fehler: 413 nur, wenn
// wirklich der MaxBytesReader gedeckelt hat (die Datei war zu groß). Alles andere
// — fehlende Boundary, kaputter Multipart-Rahmen, abgebrochener Upload — ist ein
// fehlerhafter Request und bekommt 400, nicht die irreführende Zu-groß-Meldung.
func writeMultipartError(w http.ResponseWriter, err error, tooLargeMsg string) {
	if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
		writeError(w, http.StatusRequestEntityTooLarge, tooLargeMsg)
		return
	}
	writeError(w, http.StatusBadRequest, "Ungültiger Upload (fehlerhaftes Multipart-Formular)")
}

// serverError writes a 500 with a safe public message and stashes the underlying cause
// on the request record, so the central request logger emits it at Error level with the
// request id (finding OPS-01) instead of the handler dropping err silently. Prefer this
// over a bare writeError(w, 500, ...) at any DB/internal failure.
func serverError(w http.ResponseWriter, r *http.Request, publicMsg string, err error) {
	auth.SetRequestError(r.Context(), err)
	writeError(w, http.StatusInternalServerError, publicMsg)
}

var errNotJSON = errors.New("content type must be application/json")

func decodeJSON(r *http.Request, dst any) error {
	// Require a JSON content type when one is declared. A cross-site HTML form can
	// only send urlencoded/multipart/text-plain bodies, so rejecting those closes
	// CSRF on JSON endpoints (including login) without needing CORS. An absent type
	// is allowed — browsers always set one on cross-site form POSTs, and some
	// internal callers omit it.
	if ct := r.Header.Get("Content-Type"); ct != "" {
		if mt, _, err := mime.ParseMediaType(ct); err != nil || mt != "application/json" {
			return errNotJSON
		}
	}
	dec := json.NewDecoder(io.LimitReader(r.Body, maxJSONBody))
	dec.DisallowUnknownFields()
	return dec.Decode(dst)
}

// maxJSONBody deckelt jeden JSON-Rumpf. Als blosse Zahl in decodeJSON konnte keine
// Grenze, die INNERHALB eines JSON-Rumpfs gilt, sich auf sie beziehen — siehe
// maxSignatureBytes (handover.go), das genau daran vorbeizielte.
const maxJSONBody = 1 << 20 // 1 MiB

// pathID extracts the positive int64 "id" path value.
func pathID(r *http.Request) (int64, bool) {
	s := r.PathValue("id")
	if !validNumericParamLength(s) {
		return 0, false
	}
	id, err := strconv.ParseInt(s, 10, 64)
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}

func trim(s string) string { return strings.TrimSpace(s) }

// totalCount sets X-Total-Count from the given COUNT query so a client can detect a
// truncated (paged) listing instead of silently missing rows past the limit (finding
// API-29). Best-effort: a count failure only omits the header, never fails the list.
func (h *Handler) totalCount(w http.ResponseWriter, ctx context.Context, query string, args ...any) {
	var n int64
	if err := h.Pool.QueryRow(ctx, query, args...).Scan(&n); err == nil {
		w.Header().Set("X-Total-Count", strconv.FormatInt(n, 10))
	}
}

// pageParams parses ?limit and ?offset for list endpoints, applying a default
// page size and a hard maximum so a single request can never pull an unbounded
// result set into memory.
func pageParams(r *http.Request, defLimit, maxLimit int) (limit, offset int) {
	limit = defLimit
	if l := r.URL.Query().Get("limit"); l != "" && validNumericParamLength(l) {
		if n, err := strconv.Atoi(l); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > maxLimit {
		limit = maxLimit
	}
	if o := r.URL.Query().Get("offset"); o != "" && validNumericParamLength(o) {
		if n, err := strconv.Atoi(o); err == nil && n > 0 {
			offset = n
		}
	}
	return limit, offset
}

// execer is the subset of *pgxpool.Pool and pgx.Tx used to write an audit row,
// so the row can be inserted either standalone (post-commit, best-effort) or
// inside a money transaction (atomic with the mutation).
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// actorFrom derives the acting user (id, name) from the request context, or
// (0, "") when none is present (e.g. before login).
//
// Ein Kontext, den ContextWithSystemActor markiert hat, liefert (0, "system") —
// damit ein Hintergrundlauf, der einen echten Handler über einen synthetischen
// Request antreibt, im Protokoll dieselbe Herkunft trägt wie seine eigene
// Zusammenfassung über AuditSystem, statt als namenloser Akteur zu erscheinen.
func actorFrom(r *http.Request) (int64, string) {
	if u, ok := auth.UserFrom(r.Context()); ok {
		return u.ID, u.Username
	}
	if auth.IsSystemActor(r.Context()) {
		return 0, "system"
	}
	return 0, ""
}

// audit writes an entry to the audit log, deriving the acting user from the
// request context. Failures are ignored so auditing never breaks a request.
//
// This is the post-commit, best-effort path (separate connection). For money
// mutations use auditChangeTx inside the transaction so the trail is atomic with
// the change (BAO §131) — a crash can never leave a booked change without its
// audit row.
func (h *Handler) audit(r *http.Request, action, entity string, id int64, summary string) {
	h.auditChange(r, action, entity, id, summary, nil)
}

// auditTx is audit's transactional twin: a plain summary entry (a bulk run, an
// import) written through q, so it commits and rolls back with the mutation.
func (h *Handler) auditTx(ctx context.Context, q execer, r *http.Request, action, entity string, id int64, summary string) error {
	actorID, actorName := actorFrom(r)
	return auditExec(ctx, q, actorID, actorName, action, entity, id, summary, nil)
}

// auditChangeTx writes an audit entry through q — pass the money transaction's
// pgx.Tx so the row commits atomically with the mutation and rolls back with it.
// The error is returned so the caller fails (and rolls back) the tx on an audit
// write failure: a booked money change must not persist without its trail.
// Records per-field before/after values (pass the result of diffFields); a
// nil/empty changes is stored as NULL.
func (h *Handler) auditChangeTx(ctx context.Context, q execer, r *http.Request, action, entity string, id int64, summary string, changes any) error {
	actorID, actorName := actorFrom(r)
	return auditExec(ctx, q, actorID, actorName, action, entity, id, summary, changes)
}

// auditChange is like audit but also records per-field before/after values
// (pass the result of diffFields for updates). A nil/empty changes is stored as
// NULL.
func (h *Handler) auditChange(r *http.Request, action, entity string, id int64, summary string, changes any) {
	actorID, actorName := actorFrom(r)
	h.auditInsert(r, actorID, actorName, action, entity, id, summary, changes)
}

// strPtr renders a *string for an audit diff: nil stays nil so "not set" remains
// distinguishable from an empty value.
func strPtr(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

// auditDate renders an optional date for an audit diff. Like strPtr, nil stays nil
// so "no end date" stays distinguishable from a date that happens to be empty.
func auditDate(t *time.Time) any {
	if t == nil {
		return nil
	}
	return t.Format("2006-01-02")
}

// blobState describes a binary column for an audit diff without reading it into
// the trail. The bytes themselves (a floor plan, a geometry blob) are noise in a
// log and can be large; what an auditor needs is whether it was set and whether it
// changed, which the size captures.
func blobState(b []byte) string {
	if len(b) == 0 {
		return "leer"
	}
	return "gesetzt (" + strconv.Itoa(len(b)) + " B)"
}

// geometryAudit gives the trail's before and after for a geometry blob (a floor
// plan, a spot's geometry). Whether it changed is decided on the decoded
// documents, not on their size or spelling: JSONB stores keys in its own order and
// without spaces, a request sends them as it likes, and {"w":3} becomes {"w":2}
// without a byte more or less. Unchanged, both values are the same and diffFields
// leaves the field out; changed, the after side says so, still without the payload.
func geometryAudit(prev, next []byte) (before, after string) {
	if sameJSONDocument(prev, next) {
		s := blobState(next)
		return s, s
	}
	if len(next) == 0 {
		return blobState(prev), blobState(next)
	}
	return blobState(prev), "geändert (" + strconv.Itoa(len(next)) + " B)"
}

// exactNumbers replaces every json.Number in a decoded document by its exact
// value in lowest terms, so equal numbers compare equal however they are spelled.
func exactNumbers(v any) (any, bool) {
	switch t := v.(type) {
	case json.Number:
		// 1e1000000 is a valid JSON number, and its exact value is a million digits long.
		// What no plan contains compares by its spelling.
		if e := strings.IndexAny(string(t), "eE"); len(t) > 64 || e >= 0 && len(strings.TrimLeft(string(t[e+1:]), "+-0")) > 2 {
			return "=" + string(t), true
		}
		r, ok := new(big.Rat).SetString(string(t))
		if !ok {
			return nil, false
		}
		return "#" + r.RatString(), true
	case map[string]any:
		for k, e := range t {
			n, ok := exactNumbers(e)
			if !ok {
				return nil, false
			}
			t[k] = n
		}
	case []any:
		for i, e := range t {
			n, ok := exactNumbers(e)
			if !ok {
				return nil, false
			}
			t[i] = n
		}
	case string:
		// Kept apart from the numbers' "#…" form.
		return "$" + t, true
	}
	return v, true
}

// sameJSONDocument reports whether two JSON texts hold the same value: objects
// compare by key, numbers by value. Absent and null count as the same. A text
// that does not decode compares by its bytes.
func sameJSONDocument(a, b []byte) bool {
	decode := func(raw []byte) (any, bool) {
		var v any
		if len(raw) == 0 {
			return nil, true
		}
		// Numbers as written, then by their exact value: float64 would make
		// 9007199254740992 and …993 the same, while 2 and 2.0 are.
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		if err := d.Decode(&v); err != nil {
			return nil, false
		}
		if _, err := d.Token(); err != io.EOF {
			return nil, false
		}
		v, ok := exactNumbers(v)
		return v, ok
	}
	av, aok := decode(a)
	bv, bok := decode(b)
	if !aok || !bok {
		return string(a) == string(b)
	}
	return reflect.DeepEqual(av, bv)
}

// auditSnapshot renders values as {field: {old: null, new: v}} — "this is what it
// became", with no claim about what it was before.
//
// Use it wherever the previous value is genuinely unknown, or where the entry is a
// COUNT or an outcome rather than a field transition (how many positions were
// settled, which period was booked). Inventing an old value there is worse than
// omitting one: a fabricated `false -> true` asserts a transition that may never
// have happened, and diffFields would silently drop any key whose sides are equal,
// losing exactly the identifying field the entry exists for.
func auditSnapshot(values map[string]any) map[string]any {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]any, len(values))
	for k, v := range values {
		out[k] = map[string]any{"old": nil, "new": v}
	}
	return out
}

// AuditValues is the exported form of auditSnapshot, for the background jobs that
// live in other packages and record an outcome rather than a before/after.
func AuditValues(values map[string]any) map[string]any { return auditSnapshot(values) }

// mergeChanges combines change maps (e.g. a real diff plus an auditSnapshot of the
// outcome fields) into one changes object. Later maps win on a key collision.
func mergeChanges(maps ...map[string]any) map[string]any {
	out := map[string]any{}
	for _, m := range maps {
		for k, v := range m {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// auditCreated records a creation together with the values the new row was given,
// as {field: {old: null, new: value}} — the mirror image of auditDeleted. Without
// it a "created X" entry proves only THAT something appeared, never with which
// values, so a later edit cannot be told apart from the original state.
//
// Note for both helpers: events that are not data changes (login, backup, restore,
// reminders, imports) deliberately keep a plain summary — they have no fields to
// diff, and inventing one would only add noise to the trail.
func (h *Handler) auditCreated(r *http.Request, entity string, id int64, summary string, snapshot map[string]any) {
	// auditSnapshot already produces exactly {field: {old: nil, new: v}} and returns nil
	// for an empty input, which is what a creation needs. (auditDeleted cannot share it:
	// its map is the mirror image, {old: v, new: nil}.)
	h.auditChange(r, "create", entity, id, summary, auditSnapshot(snapshot))
}

func (h *Handler) auditCreatedTx(ctx context.Context, tx execer, r *http.Request, entity string, id int64, summary string, snapshot map[string]any) error {
	return h.auditChangeTx(ctx, tx, r, "create", entity, id, summary, auditSnapshot(snapshot))
}

// auditDeleted records a deletion together with the identifying values of the row
// that was removed. This matters more than any other audit case: once the row is
// gone, an entry that carries only an id can never be resolved back to WHAT was
// deleted. Callers get the snapshot from `DELETE … RETURNING`, so it costs no extra
// query and is atomic with the delete. Values still pass the redaction choke point.
func (h *Handler) auditDeleted(r *http.Request, entity string, id int64, summary string, snapshot map[string]any) {
	var changes map[string]any
	if len(snapshot) > 0 {
		changes = make(map[string]any, len(snapshot))
		for k, v := range snapshot {
			changes[k] = map[string]any{"old": v, "new": nil} // deleted: old value, no new one
		}
	}
	h.auditChange(r, "delete", entity, id, summary, changes)
}

func (h *Handler) auditDeletedTx(ctx context.Context, tx execer, r *http.Request, entity string, id int64, summary string, snapshot map[string]any) error {
	var changes map[string]any
	if len(snapshot) > 0 {
		changes = make(map[string]any, len(snapshot))
		for k, v := range snapshot {
			changes[k] = map[string]any{"old": v, "new": nil}
		}
	}
	return h.auditChangeTx(ctx, tx, r, "delete", entity, id, summary, changes)
}

// auditAs writes an audit entry with an explicit acting user. Use this where the
// user is not yet in the request context (e.g. at login).
func (h *Handler) auditAs(r *http.Request, actorID int64, actorName, action, entity string, id int64, summary string) {
	h.auditInsert(r, actorID, actorName, action, entity, id, summary, nil)
}

func (h *Handler) auditInsert(r *http.Request, actorID int64, actorName, action, entity string, id int64, summary string, changes any) {
	// Best-effort, post-commit: never break a request on an audit failure — but do
	// surface it, so a silent gap in the audit trail is at least visible in the logs
	// (finding MAINT-02). Auditability is mandatory for these operations.
	if err := auditExec(r.Context(), h.Pool, actorID, actorName, action, entity, id, summary, changes); err != nil {
		slog.Error("audit write failed", "action", action, "entity", entity, "entity_id", id, "err", err)
	}
}

// AuditSystem records an action taken outside a request handler: a scheduled backup,
// the retention sweep, the archival job. It routes through auditExec like every other
// path, so the redaction choke point still applies and a background job cannot leak a
// secret into the trail either.
//
// The actor comes from ctx when one is there. Several of these paths are reachable
// BOTH from a background sweep and from a request (archival runs on every settlement
// toggle), and hard-coding "system" attributed a user's own action to nobody — the
// destructive half of an operator's click losing its attribution is exactly what an
// audit trail must not do. Only a genuinely request-less caller records "system".
//
// changes is taken as-is, like auditChange and auditChangeTx: a caller with a real
// before/after passes diffFields, a caller with only an outcome passes auditSnapshot.
// Wrapping it here would have silently double-nested any future diffFields caller.
//
// Exported because the schedulers live outside this package (internal/backup cannot
// import handlers — handlers already imports it), so main injects this as a callback.
// Best-effort: a failed audit write must never abort a backup or a sweep.
func (h *Handler) AuditSystem(ctx context.Context, action, entity string, id int64, summary string, changes any) {
	var actorID int64
	actorName := "system"
	if u, ok := auth.UserFrom(ctx); ok {
		actorID, actorName = u.ID, u.Username
	}
	if err := auditExec(ctx, h.Pool, actorID, actorName, action, entity, id, summary, changes); err != nil {
		slog.Warn("audit: system entry failed", "action", action, "entity", entity, "err", err)
	}
}

// auditExec inserts one audit row through q (pool or tx) and returns the write
// error. It is the single INSERT shared by the best-effort and transactional
// paths, so the row shape stays identical either way.
func auditExec(ctx context.Context, q execer, actorID int64, actorName, action, entity string, id int64, summary string, changes any) error {
	var uid *int64
	if actorID > 0 {
		uid = &actorID
	}
	var entID *int64
	if id > 0 {
		entID = &id
	}
	var changesArg any // nil -> SQL NULL
	if changes != nil {
		// Redact BEFORE marshaling — this is the single choke point every audit
		// write passes through, so a secret cannot reach the trail even if a call
		// site forgets to exclude the field (see audit_redact.go).
		if b, err := json.Marshal(redactChanges(normalizeChanges(changes))); err == nil && string(b) != "null" {
			changesArg = string(b)
		}
	}
	_, err := q.Exec(ctx,
		`INSERT INTO audit_log (user_id, username, action, entity, entity_id, summary, changes)
		 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
		uid, actorName, action, entity, entID, summary, changesArg)
	return err
}

// diffFields compares the JSON representations of old and new and returns the
// changed fields as {"field": {"old": x, "new": y}}, or nil if nothing changed.
// Fields named in skip (e.g. timestamps) are ignored.
func diffFields(oldObj, newObj any, skip ...string) map[string]any {
	om, nm := toJSONMap(oldObj), toJSONMap(newObj)
	skipset := make(map[string]bool, len(skip))
	for _, s := range skip {
		skipset[s] = true
	}
	out := map[string]any{}
	for k, nv := range nm {
		if skipset[k] {
			continue
		}
		if ov, ok := om[k]; !ok || !reflect.DeepEqual(ov, nv) {
			out[k] = map[string]any{"old": om[k], "new": nv}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func toJSONMap(v any) map[string]any {
	m := map[string]any{}
	if v == nil {
		return m
	}
	if b, err := json.Marshal(v); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}
