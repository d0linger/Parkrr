package handlers

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// waCookie carries only an opaque ceremony id; the actual WebAuthn ceremony state
// (challenge) lives server-side in webauthn_ceremonies (finding SH-03), so it
// expires and is single-use rather than being a replayable, self-contained cookie.
const waCookie = "parkrr_wa"

// waCeremonyTTL bounds how long a begun ceremony may be finished.
const waCeremonyTTL = 5 * time.Minute

type waCeremony struct {
	Session webauthn.SessionData `json:"s"`
	Name    string               `json:"n,omitempty"`
}

// newCeremonyID returns an unguessable id used as the ceremony's primary key and
// the value of the cookie that ties a finish request back to its begin.
func newCeremonyID() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// Capabilities reports optional features to the (possibly unauthenticated)
// client so the UI can adapt — currently whether passkeys are available.
func (h *AuthHandler) Capabilities(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{
		"passkeys": h.WebAuthn != nil && h.WebAuthn.Enabled(),
		"mail":     h.Mail != nil && h.Mail.Enabled(),
		// Passkey-only (Hundert 42): die Anmeldemaske soll den Passwortteil gar
		// nicht erst zeigen, statt ihn beim Absenden scheitern zu lassen.
		"passkey_only": h.PasskeyOnly,
	})
}

func (h *AuthHandler) passkeysEnabled(w http.ResponseWriter) bool {
	if h.WebAuthn == nil || !h.WebAuthn.Enabled() {
		writeError(w, http.StatusNotFound, "passkeys are not enabled")
		return false
	}
	return true
}

// storeCeremony persists the ceremony state server-side (expiring, single-use)
// and sets a short-lived cookie carrying only the opaque id. Expired rows are
// pruned opportunistically (the table is tiny and short-lived).
func (h *AuthHandler) storeCeremony(ctx context.Context, w http.ResponseWriter, sd webauthn.SessionData, name string) error {
	blob, err := json.Marshal(waCeremony{Session: sd, Name: name})
	if err != nil {
		return err
	}
	id, err := newCeremonyID()
	if err != nil {
		return err
	}
	_, _ = h.Pool.Exec(ctx, `DELETE FROM webauthn_ceremonies WHERE expires_at < now()`)
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO webauthn_ceremonies (id, data, expires_at) VALUES ($1,$2,$3)`,
		id, blob, time.Now().Add(waCeremonyTTL)); err != nil {
		return err
	}
	// Secure is unconditionally true: WebAuthn only runs in a secure context
	// (HTTPS, or http://localhost which browsers treat as secure and still send
	// Secure cookies to), so this cookie never needs to work over plain HTTP.
	http.SetCookie(w, &http.Cookie{
		Name: waCookie, Value: id, Path: "/", MaxAge: int(waCeremonyTTL.Seconds()),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
	return nil
}

// errNoCeremony reports a missing, unknown, expired, consumed or unreadable
// ceremony — a client-side condition, unlike a transient database error.
var errNoCeremony = errors.New("no ceremony in progress")

// loadCeremony atomically claims the ceremony named by the cookie: it locks the
// row, verifies it is unconsumed and unexpired, and marks it consumed — so a
// captured cookie can be used at most once, and a concurrent finish loses the
// race (finding SH-03).
func (h *AuthHandler) loadCeremony(ctx context.Context, r *http.Request) (waCeremony, error) {
	var cer waCeremony
	c, err := r.Cookie(waCookie)
	if err != nil || c.Value == "" {
		return cer, errNoCeremony
	}
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return cer, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var data []byte
	if err := tx.QueryRow(ctx,
		`SELECT data FROM webauthn_ceremonies
		 WHERE id=$1 AND consumed_at IS NULL AND expires_at > now()
		 FOR UPDATE`, c.Value).Scan(&data); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return cer, errNoCeremony
		}
		return cer, err
	}
	if _, err := tx.Exec(ctx, `UPDATE webauthn_ceremonies SET consumed_at=now() WHERE id=$1`, c.Value); err != nil {
		return cer, err
	}
	if err := tx.Commit(ctx); err != nil {
		return cer, err
	}
	if err := json.Unmarshal(data, &cer); err != nil {
		return cer, errNoCeremony
	}
	return cer, nil
}

// clearCeremony deletes the ceremony row (by cookie id) and expires the cookie.
func (h *AuthHandler) clearCeremony(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(waCookie); err == nil && c.Value != "" {
		_, _ = h.Pool.Exec(ctx, `DELETE FROM webauthn_ceremonies WHERE id=$1`, c.Value)
	}
	// Deletion cookie mirroring how the ceremony cookie was set (Secure always on).
	http.SetCookie(w, &http.Cookie{
		Name: waCookie, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
}

// --- Registration (authenticated) ---

// PasskeyRegisterBegin returns credential-creation options for enrolling a new
// passkey and stashes the challenge in an encrypted cookie.
func (h *AuthHandler) PasskeyRegisterBegin(w http.ResponseWriter, r *http.Request) {
	if !h.passkeysEnabled(w) {
		return
	}
	u, _ := auth.UserFrom(r.Context())
	var body struct {
		Name string `json:"name"`
		// Password re-authenticates when the login is no longer recent (step-up,
		// finding SH-02). Checked BEFORE the ceremony so the client can prompt for
		// it without wasting an authenticator touch.
		Password string `json:"password"`
	}
	_ = decodeJSON(r, &body) // name is optional

	body.Name = trim(body.Name)
	if !validNameLength(body.Name) {
		writeError(w, http.StatusBadRequest, "name is too long")
		return
	}
	// Step-up: registering a durable new factor requires a recent primary-factor
	// login, or the account password if that window has closed (finding SH-02).
	if !h.requireStepUp(w, r, u, body.Password) {
		return
	}
	// Eine bestehende Sperre auch hier durchsetzen, AUCH wenn das Step-up-Fenster
	// noch offen war: requireStepUp ruft checkRateLimit nur auf dem Passwort-Zweig
	// auf, bei frischer Anmeldung kehrt es sofort zurueck und liess diesen
	// Endpunkt bis hierher ungeprueft. PasskeyRegisterFinish prueft an genau
	// dieser Stelle bereits — Begin zieht nach. Das ist eine reine PRUEFUNG: sie
	// zaehlt nichts und greift nur, wenn anderswo (Login, Re-Auth, Finish) bereits
	// genug Fehlversuche aufgelaufen sind.
	key, ip, ok := h.checkRateLimit(w, r, u.Username)
	if !ok {
		return
	}
	// This endpoint has a dedicated ceremony-start budget below; the shared
	// credential budget is only consulted as a gate and is not spent on success.
	h.refundReauth(key, ip)
	// Deshalb zusaetzlich der eigene Zaehler: Begin verbucht selbst nie einen
	// Fehlversuch, also wuerde die Pruefung oben eine frisch angemeldete Sitzung
	// niemals stoppen — sie koennte BeginRegistration + storeCeremony beliebig oft
	// ausloesen und je Aufruf eine Zeile in webauthn_ceremonies schreiben (5
	// Minuten Lebensdauer, nur abgelaufene werden aufgeraeumt). Consume zaehlt
	// jeden Start und prueft im selben Schloss, damit gleichzeitige Anfragen nicht
	// gemeinsam durch die Luecke zwischen Pruefung und Zaehlung rutschen (nachge-
	// messen: es sind wenige, aber die Luecke gibt es). Verbucht wird VOR
	// der Zeremonie, sonst waere der Fehlerpfad ein Freifahrtschein.
	if ok, wait := h.CeremonyLimiter.Consume(strings.ToLower(u.Username)); !ok {
		w.Header().Set("Retry-After", formatSeconds(wait))
		// Keep this event free of request data: ClientIP may contain forwarded headers.
		slog.Warn("passkey register begin throttle active")
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return
	}

	opts, sd, err := h.WebAuthn.BeginRegistration(r.Context(), u)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start passkey registration")
		return
	}
	if err := h.storeCeremony(r.Context(), w, *sd, body.Name); err != nil {
		writeError(w, http.StatusInternalServerError, "could not start passkey registration")
		return
	}
	writeJSON(w, http.StatusOK, opts)
}

// PasskeyRegisterFinish verifies the attestation and stores the credential.
func (h *AuthHandler) PasskeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	if !h.passkeysEnabled(w) {
		return
	}
	u, _ := auth.UserFrom(r.Context())
	// Throttle: cap repeated failed attestation verifications (CPU-heavy) per
	// user, matching the TOTP-enable ceremony.
	key, ip, ok := h.checkRateLimit(w, r, u.Username)
	if !ok {
		return
	}
	cer, err := h.loadCeremony(r.Context(), r)
	if err != nil {
		h.refundReauth(key, ip)
		writeError(w, http.StatusBadRequest, "passkey registration expired, please retry")
		return
	}
	h.clearCeremony(r.Context(), w, r)
	id, err := h.WebAuthn.FinishRegistration(r.Context(), u, cer.Session, r, cer.Name)
	if err != nil {
		// The session ended while the ceremony ran (e.g. an admin reset all factors):
		// nothing was stored, and it is no verification failure either.
		if errors.Is(err, auth.ErrRegistrationSessionGone) {
			h.refundReauth(key, ip)
			writeError(w, http.StatusUnauthorized, "not authenticated")
			return
		}
		// Only a real verification failure counts toward the throttle; a backend
		// error is transient and must not lock the user out.
		if errors.Is(err, auth.ErrWebAuthnInternal) {
			h.refundReauth(key, ip)
			slog.Error("passkey registration backend error", "user", u.Username, "err", err)
			writeError(w, http.StatusInternalServerError, "could not register passkey")
			return
		}
		h.recordReauthFailure(key, ip)
		slog.Warn("passkey registration failed", "user", u.Username, "err", err)
		writeError(w, http.StatusBadRequest, "could not verify passkey")
		return
	}
	h.resetReauth(key, ip)
	h.audit(r, "create", "passkey", id, u.Username+" registered a passkey")
	writeJSON(w, http.StatusCreated, map[string]string{"status": "registered"})
}

// --- Listing / deletion (authenticated) ---

// ListPasskeys returns the current user's registered passkeys.
func (h *AuthHandler) ListPasskeys(w http.ResponseWriter, r *http.Request) {
	if h.WebAuthn == nil || !h.WebAuthn.Enabled() {
		writeJSON(w, http.StatusOK, []auth.CredentialInfo{})
		return
	}
	u, _ := auth.UserFrom(r.Context())
	creds, err := h.WebAuthn.ListCredentials(r.Context(), u.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, creds)
}

// DeletePasskey removes one of the current user's passkeys.
func (h *AuthHandler) DeletePasskey(w http.ResponseWriter, r *http.Request) {
	if !h.passkeysEnabled(w) {
		return
	}
	u, _ := auth.UserFrom(r.Context())
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// Check lockouts even for a recent session. This gate is not a password
	// attempt: refund only its reservation, preserving earlier failures.
	key, ip, ok := h.checkRateLimit(w, r, u.Username)
	if !ok {
		return
	}
	h.refundReauth(key, ip)

	var body struct {
		Password string `json:"password"`
	}
	// Older clients send no DELETE body. When present, accept exactly one bounded
	// JSON document; decodeJSON also enforces content type and known fields.
	payload, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBody+1))
	if err != nil || len(payload) > maxJSONBody || (len(bytes.TrimSpace(payload)) > 0 && !json.Valid(payload)) {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	bodyRequest := *r
	bodyRequest.Body = io.NopCloser(bytes.NewReader(payload))
	if err := decodeJSON(&bodyRequest, &body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if !h.requireStepUp(w, r, u, body.Password) {
		return
	}

	n, lastCredential, err := h.WebAuthn.DeleteCredentialSafely(r.Context(), u.ID, id, h.PasskeyOnly)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete passkey")
		return
	}
	if lastCredential {
		writeError(w, http.StatusConflict, "Im Passkey-only-Modus muss mindestens ein Passkey erhalten bleiben")
		return
	}
	if n == 0 {
		writeError(w, http.StatusNotFound, "passkey not found")
		return
	}
	// Credential material is never read back — the trail records that a passkey of
	// this user was removed, never the key itself.
	h.auditDeleted(r, "passkey", id, u.Username+" removed a passkey",
		map[string]any{"user": u.Username})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// --- Login (public) ---

// throttlePasskeyLogin enforces the shared login throttle on the usernameless
// passkey login endpoints, keyed by client IP (there is no username to key on).
// It mirrors the password-login lockout so repeated failed assertions — or a
// locked-out client hammering the challenge endpoint — are rejected with a 429,
// on top of the coarse global per-IP rate limit. Failures are recorded by
// PasskeyLoginFinish; a successful login resets the counter.
func (h *AuthHandler) throttlePasskeyLogin(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip := h.Auth.ClientIP(r)
	key := "passkey|" + h.Auth.ThrottleIP(r)
	allowed, wait := h.Limiter.Allowed(key)
	if !allowed {
		w.Header().Set("Retry-After", formatSeconds(wait))
		slog.Warn("passkey throttle active", "ip", ip, "path", r.URL.Path)
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return key, false
	}
	return key, true
}

func (h *AuthHandler) consumePasskeyLogin(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip := h.Auth.ClientIP(r)
	key := "passkey|" + h.Auth.ThrottleIP(r)
	if ok, wait := h.Limiter.Consume(key); !ok {
		w.Header().Set("Retry-After", formatSeconds(wait))
		slog.Warn("passkey throttle active", "ip", ip, "path", r.URL.Path)
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return key, false
	}
	return key, true
}

// PasskeyLoginBegin returns assertion options for a usernameless passkey login.
func (h *AuthHandler) PasskeyLoginBegin(w http.ResponseWriter, r *http.Request) {
	if !h.passkeysEnabled(w) {
		return
	}
	if _, ok := h.throttlePasskeyLogin(w, r); !ok {
		return
	}
	ceremonyKey := "passkey-login|" + h.Auth.ThrottleIP(r)
	if ok, wait := h.CeremonyLimiter.Consume(ceremonyKey); !ok {
		w.Header().Set("Retry-After", formatSeconds(wait))
		slog.Warn("passkey login begin throttle active")
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return
	}
	opts, sd, err := h.WebAuthn.BeginLogin()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not start passkey login")
		return
	}
	if err := h.storeCeremony(r.Context(), w, *sd, ""); err != nil {
		writeError(w, http.StatusInternalServerError, "could not start passkey login")
		return
	}
	writeJSON(w, http.StatusOK, opts)
}

// PasskeyLoginFinish verifies the assertion and starts a session.
func (h *AuthHandler) PasskeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	if !h.passkeysEnabled(w) {
		return
	}
	key, ok := h.consumePasskeyLogin(w, r)
	if !ok {
		return
	}
	cer, err := h.loadCeremony(r.Context(), r)
	if err != nil {
		// Only a transient database error is refunded. An unknown or expired
		// ceremony id keeps its attempt, so forged cookies spend the login budget.
		if !errors.Is(err, errNoCeremony) {
			h.Limiter.Refund(key)
		}
		writeError(w, http.StatusBadRequest, "passkey login expired, please retry")
		return
	}
	h.clearCeremony(r.Context(), w, r)

	login, err := h.WebAuthn.FinishLogin(r.Context(), cer.Session, r)
	uid := login.UserID
	if errors.Is(err, auth.ErrPasskeySuspended) {
		h.auditAs(r, uid, login.Username, "security", "passkey", login.PasskeyID, login.Username+": passkey suspended after clone warning")
		writeError(w, http.StatusUnauthorized, "passkey login failed")
		return
	}
	if err != nil {
		// A backend error is not a brute-force signal; don't spend the throttle
		// budget on it and surface it as a server error.
		if errors.Is(err, auth.ErrWebAuthnInternal) {
			h.Limiter.Refund(key)
			slog.Error("passkey login backend error", "ip", h.Auth.ClientIP(r), "err", err)
			writeError(w, http.StatusInternalServerError, "passkey login failed")
			return
		}
		slog.Warn("passkey login failed", "ip", h.Auth.ClientIP(r), "err", err)
		writeError(w, http.StatusUnauthorized, "passkey login failed")
		return
	}
	u, err := h.userByID(r.Context(), uid)
	if err != nil {
		// The assertion already verified cryptographically; a failure here is a
		// DB/stale-credential issue, not a brute-force attempt, so it must not
		// spend the IP's throttle budget — just log it.
		slog.Warn("passkey login: user lookup failed after verification", "user_id", uid, "err", err)
		h.Limiter.Refund(key)
		writeError(w, http.StatusUnauthorized, "passkey login failed")
		return
	}
	// Eine gültige Assertion beweist den BESITZ des Schlüssels, nicht die Berechtigung.
	// Ein gesperrtes Konto darf hier nicht weiterkommen: sonst entstünde eine frische
	// Sitzungszeile für ein Konto, dessen Sitzungen beim Sperren gerade gelöscht
	// wurden, und das Protokoll behauptete eine Anmeldung, die nie gelten durfte.
	// Dieselbe unspezifische Meldung wie oben — der Sperrzustand ist nichts, was ein
	// Anmeldeversuch ausplaudern soll. Anmeldeversuche auf gesperrte Konten behalten
	// die Drosselstrafe (kein Refund), um Schleifen/Hammering abzufangen (wie beim Passwort-Login).
	if u.Disabled {
		slog.Warn("passkey login rejected: account disabled", "user_id", uid)
		h.UserLimiter.RecordFailure(accountThrottleKey(u.Username, false))
		writeError(w, http.StatusUnauthorized, "passkey login failed")
		return
	}
	// Tie the session to the credential that just signed (audit AUTH-04): an admin
	// 2FA reset or passkey deletion that committed after the assertion verified
	// must not leave a fresh factor-verified session behind.
	if err := h.Auth.CreatePasskeySession(r.Context(), w, r, uid, login.CredentialID); err != nil {
		if errors.Is(err, auth.ErrCredentialChanged) {
			slog.Warn("passkey login rejected: credential removed during login", "user_id", uid)
			h.UserLimiter.RecordFailure(accountThrottleKey(u.Username, false))
			writeError(w, http.StatusUnauthorized, "passkey login failed")
			return
		}
		h.Limiter.Refund(key)
		writeError(w, http.StatusInternalServerError, "could not create session")
		return
	}
	h.Limiter.Reset(key)
	// A verified passkey login is proof of identity for this account, so clear the
	// per-account failure counter too — matching password Login, which resets both
	// limiters on success. Otherwise a user who was password-throttled would stay
	// throttled even after a successful passkey login. The passkey path is
	// usernameless, so key the reset by the resolved account name (as UserLimiter is).
	h.UserLimiter.Reset(accountThrottleKey(u.Username, false))
	h.UserLimiter.Reset(accountThrottleKey(u.Username, true))
	h.Auth.SetKnownDevice(w, r, u.Username)
	slog.Info("login", "user", u.Username, "user_id", uid, "ip", h.Auth.ClientIP(r),
		"role", u.Role, "method", "passkey")
	h.auditAs(r, uid, u.Username, "login", "user", uid, u.Username+" signed in (passkey)")
	// Finding P-06: a clone warning means the authenticator's sign counter did not
	// advance (possible cloned key). Record it as a security audit event; the
	// credential is deleted too when PARKRR_WEBAUTHN_SUSPEND_ON_CLONE is set.
	if login.CloneWarning {
		h.auditAs(r, uid, u.Username, "security", "passkey", login.PasskeyID, u.Username+": passkey clone warning (sign counter did not advance)")
	}
	writeJSON(w, http.StatusOK, u)
}

// userByID loads the fields needed for a session/response — inklusive disabled,
// damit der Aufrufer ein gesperrtes Konto erkennt.
func (h *AuthHandler) userByID(ctx context.Context, id int64) (*models.User, error) {
	var u models.User
	err := h.Pool.QueryRow(ctx,
		`SELECT id, username, email, is_admin, role, totp_enabled, disabled, created_at, updated_at
		 FROM users WHERE id=$1`, id).Scan(&u.ID, &u.Username, &u.Email, &u.IsAdmin, &u.Role,
		&u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &u, nil
}
