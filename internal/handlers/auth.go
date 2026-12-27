package handlers

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// AuthHandler wires authentication endpoints to the auth Manager.
type AuthHandler struct {
	*Handler
	Auth     *auth.Manager
	WebAuthn *auth.WebAuthnService // nil when passkeys are disabled
	Limiter  *auth.LoginLimiter
	// IPLimiter throttles failures per client IP regardless of username, so
	// password-spraying (one guess against many accounts from one host) trips a
	// lockout even though each username+IP key stays under the per-account
	// threshold. Its cap is higher to tolerate a few users behind one NAT.
	//
	// Known limitation (accepted): both counters are keyed on the client IP, so an
	// attacker who rotates source addresses (botnet, proxy pool) evades them. That
	// is out of scope for an in-memory single-instance throttle; broader
	// credential-stuffing defense (breached-password checks, per-account lockout,
	// 2FA, passkeys) is layered on top and does not depend on the source IP.
	IPLimiter *auth.LoginLimiter
	// UserLimiter throttles failures per username REGARDLESS of IP, closing the
	// IP-rotation gap: a distributed attacker guessing one account from many source
	// addresses is bounded to ~20 tries / 15 min. The cooldown is deliberately SHORT
	// (1 min) so that this account-wide counter can't be weaponized to lock a real
	// user out for long — it slows brute force without becoming a lockout-DoS.
	UserLimiter *auth.LoginLimiter
	// CeremonyLimiter bounds how often ONE account may START a WebAuthn
	// registration ceremony. Deliberately separate from the three counters above:
	// those count FAILURES and are shared by login, re-auth, TOTP and passkey
	// finish, so counting a perfectly ordinary "add a passkey" click against them
	// would burn the user's own login budget — with UserLimiter being sticky and
	// IP-independent, a user could lock themselves out of logging in just by
	// opening the dialog a few times. Its own budget is therefore generous per
	// account with a short cooldown: it exists to bound a flood of ceremony rows,
	// not to punish a retry. Keyed on the username, not the IP, because the
	// endpoint is authenticated and a per-IP key would be sidestepped by rotating
	// addresses on one account.
	CeremonyLimiter *auth.LoginLimiter
}

// NewAuthHandler constructs an AuthHandler. The background login-throttle
// cleanup goroutine runs until stop is closed.
func NewAuthHandler(h *Handler, mgr *auth.Manager, wa *auth.WebAuthnService, stop <-chan struct{}, starters ...func(func())) *AuthHandler {
	ah := &AuthHandler{
		Handler:     h,
		Auth:        mgr,
		WebAuthn:    wa,
		Limiter:     auth.NewLoginLimiter(5, 10*time.Minute, 15*time.Minute),
		IPLimiter:   auth.NewLoginLimiter(20, 10*time.Minute, 15*time.Minute),
		UserLimiter: auth.NewStickyLoginLimiter(20, 15*time.Minute, 1*time.Minute),
		// Sticky, weil ein festes Fenster das Budget nach jeder kurzen Abkuehlung
		// wieder auffuellt. Nachgerechnet mit denselben Werten: klebrig erlaubt rund
		// 228 Zeremonie-Starts je Stunde und hoechstens ~19 gleichzeitig lebende
		// Zeilen, ein festes Fenster rund 885 und ~75. Also nicht "unbegrenzt",
		// sondern etwa viermal lockerer — klebrig bleibt trotzdem die richtige Wahl.
		// Die 15 sind bewusst grosszuegig: der Zaehler soll eine Flut deckeln, nicht
		// einen Nutzer bestrafen, der den Dialog ein paarmal neu oeffnet.
		CeremonyLimiter: auth.NewStickyLoginLimiter(15, 5*time.Minute, 1*time.Minute),
	}
	startWorker := func(fn func()) { go fn() }
	if len(starters) > 0 && starters[0] != nil {
		startWorker = starters[0]
	}
	startWorker(func() {
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				ah.Limiter.Cleanup()
				ah.IPLimiter.Cleanup()
				ah.UserLimiter.Cleanup()
				ah.CeremonyLimiter.Cleanup()
			}
		}
	})
	return ah
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	TOTPCode string `json:"totp_code"`
}

// checkRateLimit atomically reserves an attempt for both the username+IP and
// username-wide budgets. It returns the keys for retaining the reservation on
// failure or refunding/resetting it on success.
// Usernames are lower-cased so casing variants can't bypass the lockout. The
// per-IP spray throttle is applied only on the public login path (ipThrottled),
// not on post-auth endpoints that also use this helper.
//
// ip is the throttle bucket (IPv6 cut to its /64, auth.ThrottleKey), not the
// literal address. A browser that carries a valid known-device cookie for this
// account (auth.KnownDeviceCookie) uses its own account-wide bucket ("kd|"
// prefix): an outsider who knows the username can keep the shared bucket locked,
// but cannot lock the real user out of their own browser.
func (h *AuthHandler) checkRateLimit(w http.ResponseWriter, r *http.Request, username string) (key, ip string, ok bool) {
	ip = h.Auth.ThrottleIP(r)
	uname := accountThrottleKey(username, h.Auth.IsKnownDevice(r, username))
	key = uname + "|" + ip
	if allowed, wait := h.Limiter.Consume(key); !allowed {
		w.Header().Set("Retry-After", formatSeconds(wait))
		// Don't log the request-supplied username (clear-text-logging / PII): a
		// throttle event is identified by IP + path; the account isn't needed here.
		slog.Warn("throttle active", "ip", h.Auth.ClientIP(r), "path", r.URL.Path)
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return key, ip, false
	}
	// Per-username (IP-independent) throttle — bounds distributed brute force.
	if allowed, wait := h.UserLimiter.Consume(uname); !allowed {
		h.Limiter.Refund(key)
		w.Header().Set("Retry-After", formatSeconds(wait))
		slog.Warn("throttle active (user)", "ip", h.Auth.ClientIP(r), "path", r.URL.Path)
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return key, ip, false
	}
	return key, ip, true
}

// accountThrottleKey is the account-wide throttle key. A known device gets
// "kd|"+name. An ordinary key never starts with "kd|": a submitted name that
// itself starts with "kd|" or "u|" is escaped with "u|", so a login attempt for
// the made-up name "kd|anna" cannot fill the bucket of anna's known browser. All
// other names keep their plain lower-cased key.
func accountThrottleKey(username string, knownDevice bool) string {
	name := strings.ToLower(username)
	if knownDevice {
		return "kd|" + name
	}
	if strings.HasPrefix(name, "kd|") || strings.HasPrefix(name, "u|") {
		return "u|" + name
	}
	return name
}

// userKeyOf recovers the per-username throttle key (lower-cased username) from the
// combined "username|ip" key, by stripping the exact "|ip" suffix.
func userKeyOf(key, ip string) string { return strings.TrimSuffix(key, "|"+ip) }

// ipThrottled reserves (and 429s) one attempt on the per-IP
// spray throttle. Used only on the public login endpoint so that one host
// spraying one password across many usernames trips a lockout even though no
// single username+IP key reaches its own threshold.
func (h *AuthHandler) ipThrottled(w http.ResponseWriter, r *http.Request) bool {
	if allowed, wait := h.IPLimiter.Consume(h.Auth.ThrottleIP(r)); !allowed {
		w.Header().Set("Retry-After", formatSeconds(wait))
		slog.Warn("throttle active (ip)", "ip", h.Auth.ClientIP(r), "path", r.URL.Path)
		writeError(w, http.StatusTooManyRequests, "Zu viele Versuche – bitte in "+formatMinutes(wait)+" erneut versuchen")
		return true
	}
	return false
}

// recordLoginFailure counts a failed login against both the per-account and the
// per-IP throttle. Called only from the public login path.
func (h *AuthHandler) recordLoginFailure(key, ip string) {
	// The attempt was already consumed atomically before verification. Retaining
	// that reservation is the failure record.
}

// recordReauthFailure counts a failed re-authentication on an authenticated
// account-management endpoint (2FA enable/disable, backup-code regeneration)
// against BOTH the username|ip limiter and the per-account (IP-independent)
// limiter. checkRateLimit already CHECKS both, so recording only the username|ip
// counter let a distributed brute force rotate IPs and never trip the per-account
// lockout (finding P-02). The per-IP spray limiter is login-only and not touched.
func (h *AuthHandler) recordReauthFailure(key, ip string) {
	// The attempt was already consumed atomically before verification. Retaining
	// that reservation is the failure record.
}

func (h *AuthHandler) refundReauth(key, ip string) {
	h.Limiter.Refund(key)
	h.UserLimiter.Refund(userKeyOf(key, ip))
}

func (h *AuthHandler) refundLogin(key, ip string) {
	h.refundReauth(key, ip)
	h.IPLimiter.Refund(ip)
}

// resetReauth clears both counters after a successful re-authentication.
func (h *AuthHandler) resetReauth(key, ip string) {
	h.Limiter.Reset(key)
	h.UserLimiter.Reset(userKeyOf(key, ip))
}

// stepUpWindow is how long after a primary-factor login (password or passkey) a
// sensitive account change — adding a second factor — is allowed without
// re-authenticating (finding SH-02).
const stepUpWindow = 10 * time.Minute

// requireStepUp gates a sensitive change. It passes when the session
// authenticated within stepUpWindow; otherwise it requires the account password.
// A missing password yields 403 "reauth_required" so the client can prompt and
// retry with the password; a wrong password is throttled like a login failure.
// Returns false (and writes the response) when the caller must stop.
// The password is verified against u's own row (by id), never by username
// lookup (audit AUTH-02).
func (h *AuthHandler) requireStepUp(w http.ResponseWriter, r *http.Request, u *models.User, password string) bool {
	if t, ok := h.Auth.SessionCreatedAt(r.Context(), r); ok && time.Since(t) < stepUpWindow {
		return true
	}
	if password == "" {
		writeError(w, http.StatusForbidden, "reauth_required")
		return false
	}
	key, ip, ok := h.checkRateLimit(w, r, u.Username)
	if !ok {
		return false
	}
	if len(password) > maxPasswordLen {
		h.recordReauthFailure(key, ip)
		writeError(w, http.StatusForbidden, "Passwort ist falsch")
		return false
	}
	if _, err := h.Auth.AuthenticateUserID(r.Context(), u.ID, password); err != nil {
		h.recordReauthFailure(key, ip)
		writeError(w, http.StatusForbidden, "Passwort ist falsch")
		return false
	}
	// This password attempt succeeded, so remove only its reservation. Do not reset
	// older failures: the caller separately reserves the TOTP/passkey operation and
	// resets the complete budget only once that whole operation succeeds.
	h.refundReauth(key, ip)
	return true
}

// Login authenticates a user (with optional TOTP) and starts a session.
func (h *AuthHandler) Login(w http.ResponseWriter, r *http.Request) {
	// Passkey-only-Modus (Hundert 42): der Passwort-Weg ist abgeschaltet, es gibt
	// nur noch die Passkey-Anmeldung. Der Grund ist maschinenlesbar; die
	// Anmeldemaske blendet den Passwortteil über /api/auth/capabilities ohnehin
	// aus — dieser Riegel gilt für jeden, der den Endpunkt direkt anspricht.
	if h.PasskeyOnly {
		writeError(w, http.StatusForbidden, "password_login_disabled")
		return
	}
	var req loginRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Username = trim(req.Username)
	// Reject over-long identifiers/credentials before any state lookup: caps
	// the rate-limiter key size and avoids handing bcrypt an oversized input.
	if !validUsernameLength(req.Username) || len(req.Password) > maxPasswordLen || len(req.TOTPCode) > maxTOTPCodeLen {
		writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
		return
	}
	// Per-IP spray throttle first (independent of username), then the per-account
	// lockout. Both apply only to this public login endpoint.
	if h.ipThrottled(w, r) {
		return
	}
	key, ip, ok := h.checkRateLimit(w, r, req.Username)
	if !ok {
		h.IPLimiter.Refund(h.Auth.ThrottleIP(r))
		return
	}

	u, err := h.Auth.Authenticate(r.Context(), req.Username, req.Password)
	if err != nil {
		h.recordLoginFailure(key, ip)
		// Don't log the request-supplied username: on a bad-credentials failure it is
		// attacker-controlled and may not be a real account, so it adds unbounded
		// cardinality and needless PII to operational logs. IP + reason identify the
		// event; the per-account lockout is keyed internally (finding M-18). The 2FA
		// and login/logout events below log the RESOLVED account (password already
		// verified), matching the request logger, and stay as-is.
		slog.Warn("login failed", "ip", ip, "reason", "bad credentials")
		writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
		return
	}

	// Second factor: authenticator code or a one-time backup code.
	if u.TOTPEnabled {
		code := trim(req.TOTPCode)
		if code == "" {
			h.refundLogin(key, ip)
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error":         "two-factor code required",
				"totp_required": true,
			})
			return
		}
		// Persistent per-account second-factor budget (audit AUTH-03). Counted
		// BEFORE the check; only a successful second factor clears it below.
		failures, lockedFor, lerr := h.Auth.ReserveSecondFactorAttempt(r.Context(), u.ID, u.TOTPSecret)
		if lerr != nil {
			if errors.Is(lerr, auth.ErrCredentialChanged) {
				writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
				return
			}
			h.refundLogin(key, ip)
			writeError(w, http.StatusInternalServerError, "Zwei-Faktor-Code konnte nicht geprüft werden")
			return
		}
		if lockedFor > 0 {
			// No request data here (CodeQL go/clear-text-logging, as for #34): the IP
			// comes from a forwarded header. The request log still carries it.
			slog.Warn("login failed", "user_id", u.ID, "reason", "2fa locked")
			w.Header().Set("Retry-After", formatSeconds(lockedFor))
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"error":         "Zu viele falsche Zwei-Faktor-Codes – bitte in " + formatMinutes(lockedFor) + " erneut versuchen",
				"totp_required": true,
			})
			return
		}
		// A check that could not run is no wrong code: it must not count toward the lockout.
		notChecked := func(err error) {
			slog.Error("could not check second factor", "user_id", u.ID, "err", err)
			h.refundLogin(key, ip)
			if rerr := h.Auth.ReleaseSecondFactorAttempt(r.Context(), u.ID, u.TOTPSecret); rerr != nil {
				if errors.Is(rerr, auth.ErrCredentialChanged) {
					writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
					return
				}
				slog.Warn("could not release second-factor attempt", "user_id", u.ID, "err", rerr)
			}
			writeError(w, http.StatusInternalServerError, "Zwei-Faktor-Code konnte nicht geprüft werden")
		}
		ok := false
		if step, matched := h.Auth.ValidateEncryptedTOTPStep(u.TOTPSecret, code, time.Now()); matched {
			// Replay guard: consume the code by advancing last_totp_step atomically.
			// A code from an already-used (or older) step affects no row -> rejected.
			ct, uerr := h.Pool.Exec(r.Context(),
				`UPDATE users SET last_totp_step=$1
				  WHERE id=$2 AND last_totp_step < $1 AND totp_enabled AND totp_secret=$3`,
				step, u.ID, u.TOTPSecret)
			if uerr != nil {
				notChecked(uerr)
				return
			}
			if ct.RowsAffected() == 1 {
				ok = true
			} else {
				slog.Warn("login failed", "user", u.Username, "ip", ip, "reason", "2fa code replay")
			}
		}
		if !ok {
			var cerr error
			if ok, cerr = h.Auth.ConsumeBackupCode(r.Context(), u.ID, code); cerr != nil {
				notChecked(cerr)
				return
			}
		}
		if !ok {
			h.recordLoginFailure(key, ip)
			// No request data and no failure count in the ops log (CodeQL
			// go/clear-text-logging); the count goes to the audit entry below.
			slog.Warn("login failed", "user_id", u.ID, "reason", "bad 2fa code")
			// Repeated failures AFTER a correct password mean someone holds the
			// password: that belongs in the trail, not only in the ops log.
			if failures >= auth.SecondFactorFreeFailures {
				h.auditAs(r, u.ID, u.Username, "security", "user", u.ID, fmt.Sprintf(
					"%s: %d consecutive failed second-factor codes after a correct password; second factor temporarily locked",
					u.Username, failures))
			}
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error":         "Zwei-Faktor-Code ist ungültig",
				"totp_required": true,
			})
			return
		}
		if err := h.Auth.ResetSecondFactorFailures(r.Context(), u.ID, u.TOTPSecret); err != nil {
			if errors.Is(err, auth.ErrCredentialChanged) {
				writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
				return
			}
			slog.Warn("could not reset second-factor failures", "user_id", u.ID, "err", err)
		}
	}

	// Successful authentication clears this account's history. Only the current
	// IP reservation is refunded; older failures from a shared IP remain intact.
	h.Limiter.Reset(key)
	h.UserLimiter.Reset(userKeyOf(key, ip))
	h.IPLimiter.Refund(ip)
	// Bind the session to the verified password hash (and, for a verified second
	// factor, the TOTP secret): a password change or 2FA reset that commits while
	// this login is in flight must not leave it a surviving session.
	if err := h.Auth.CreatePasswordSession(r.Context(), w, r, u.ID, u.PasswordHash, u.TOTPSecret, u.TOTPEnabled); err != nil {
		if errors.Is(err, auth.ErrCredentialChanged) {
			writeError(w, http.StatusUnauthorized, "Benutzername oder Passwort ist falsch")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create session")
		return
	}
	h.Auth.SetKnownDevice(w, r, u.Username)
	slog.Info("login", "user", u.Username, "user_id", u.ID, "ip", h.Auth.ClientIP(r),
		"role", u.Role, "twofactor", u.TOTPEnabled)
	h.auditAs(r, u.ID, u.Username, "login", "user", u.ID, u.Username+" signed in")
	writeJSON(w, http.StatusOK, u)
}

// Logout ends the current session. Only "ended" in its answer says that this session is over,
// whether it was deleted now or was gone already. An older version answers "ok" also when no
// session cookie arrived.
func (h *AuthHandler) Logout(w http.ResponseWriter, r *http.Request) {
	// Without a session cookie there is nothing to end. The page may have meant a session whose
	// cookie was gone by the time the request left, and must not take this answer for its end.
	if auth.CurrentToken(r) == "" {
		writeJSON(w, http.StatusOK, map[string]string{"status": "no_session"})
		return
	}
	if err := h.Auth.DestroySession(r.Context(), w, r); err != nil {
		serverError(w, r, "Abmeldung nicht bestätigt – bitte erneut versuchen", err)
		return
	}
	if u, ok := auth.UserFrom(r.Context()); ok {
		slog.Info("logout", "user", u.Username, "user_id", u.ID, "ip", h.Auth.ClientIP(r))
		h.audit(r, "logout", "user", u.ID, u.Username+" signed out")
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "ended": true})
}

// Me returns the currently authenticated user.
func (h *AuthHandler) Me(w http.ResponseWriter, r *http.Request) {
	u, ok := auth.UserFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "not authenticated")
		return
	}
	writeJSON(w, http.StatusOK, u)
}

type changePasswordRequest struct {
	CurrentPassword string `json:"current_password"`
	NewPassword     string `json:"new_password"`
}

// ChangePassword lets a signed-in user change their own password.
func (h *AuthHandler) ChangePassword(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFrom(r.Context())
	var req changePasswordRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !validPasswordLength(req.NewPassword) {
		writeError(w, http.StatusBadRequest, "Das neue Passwort muss zwischen 8 und 72 Zeichen lang sein (Umlaute und Sonderzeichen zählen doppelt)")
		return
	}
	// Enforce rotation: the new password must actually change. Rejecting an
	// identical new password stops a forced reset from being no-op'd by
	// resubmitting the current one.
	if req.NewPassword == req.CurrentPassword {
		writeError(w, http.StatusBadRequest, "Das neue Passwort muss sich vom aktuellen unterscheiden")
		return
	}
	// Gate on the rate limiter and prove knowledge of the current password
	// (cheap, local bcrypt) BEFORE spending an outbound HIBP breach lookup on
	// the candidate password — otherwise the endpoint drives external requests
	// from arbitrary input before any throttle applies.
	key, ip, ok := h.checkRateLimit(w, r, u.Username)
	if !ok {
		return
	}
	// An over-long current password can't match (bcrypt caps at 72 bytes), so
	// reject it up front rather than spending a bcrypt compare on it.
	if len(req.CurrentPassword) > maxPasswordLen {
		h.recordReauthFailure(key, ip)
		writeError(w, http.StatusForbidden, "Aktuelles Passwort ist falsch")
		return
	}
	verified, err := h.Auth.AuthenticateUserID(r.Context(), u.ID, req.CurrentPassword)
	if err != nil {
		// checkRateLimit gates this flow on BOTH limiters, so feed both — a wrong
		// current password counts against the per-account throttle too. recordReauth-
		// Failure trifft Limiter + UserLimiter (nicht den login-only IPLimiter): ein
		// Passwortwechsel ist eine Re-Auth, kein Login (PR #125).
		h.recordReauthFailure(key, ip)
		writeError(w, http.StatusForbidden, "Aktuelles Passwort ist falsch")
		return
	}
	h.Limiter.Reset(key)
	h.UserLimiter.Reset(userKeyOf(key, ip))

	if h.rejectBreachedPassword(w, r, req.NewPassword) {
		return
	}

	hash, err := auth.HashPassword(req.NewPassword)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not hash password")
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update password")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	// Bind the write to the hash verified above (audit AUTH-01). Between that check
	// and this point lie a breach lookup and bcrypt; an admin reset or another
	// password change that commits meanwhile must win, not be silently overwritten
	// by this in-flight request.
	ct, err := tx.Exec(r.Context(),
		`UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2 AND password_hash=$3`,
		hash, u.ID, verified.PasswordHash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update password")
		return
	}
	if ct.RowsAffected() != 1 {
		writeError(w, http.StatusConflict, "Das Passwort wurde zwischenzeitlich geändert – bitte neu anmelden")
		return
	}
	// Terminate every existing session and bind the new password to a fresh
	// session + CSRF token in this same transaction. Cookies are emitted only
	// after commit, so a failed session insert cannot leave a changed password.
	writeSessionCookies, err := h.Auth.RotateSessionTx(r.Context(), tx, r, u.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not refresh session")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update password")
		return
	}
	writeSessionCookies(w)
	h.audit(r, "update", "user", u.ID, "changed own password")
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// --- Sessions management ---

// ListSessions returns the current user's active sessions.
func (h *AuthHandler) ListSessions(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFrom(r.Context())
	sessions, err := h.Auth.ListSessions(r.Context(), u.ID, auth.CurrentToken(r))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, sessions)
}

// RevokeSession deletes one of the current user's sessions by handle.
func (h *AuthHandler) RevokeSession(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFrom(r.Context())
	handle := r.PathValue("handle")
	if !validSessionHandleLength(handle) {
		writeError(w, http.StatusBadRequest, "handle is too long")
		return
	}
	n, err := h.Auth.RevokeSession(r.Context(), u.ID, handle)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not revoke session")
		return
	}
	if n == 0 {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	// Revoking a session is a security action: it is how a stolen session is cut off,
	// and equally how an attacker would cut off the legitimate owner.
	//
	// The handle is deliberately NOT recorded. It is left(token, 8) — the first eight
	// characters of the real session token (see auth/sessions.go) — so writing it here
	// would persist live credential material into an append-only table kept for years,
	// and `session_handle` matches no secret token, so the redaction choke point would
	// not catch it. The entity is the USER, which is the object entity_id identifies;
	// there is no session row id to point at once the row is deleted.
	h.auditChange(r, "revoke", "user", u.ID, u.Username+" revoked a session",
		auditSnapshot(map[string]any{"revoked_sessions": n}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "revoked"})
}

// RevokeOtherSessions signs the user out everywhere except the current session.
func (h *AuthHandler) RevokeOtherSessions(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFrom(r.Context())
	if err := h.Auth.RevokeOtherSessions(r.Context(), u.ID, auth.CurrentToken(r)); err != nil {
		writeError(w, http.StatusInternalServerError, "could not revoke sessions")
		return
	}
	// Signing out every other device is the standard follow-up to a suspected
	// compromise — and the standard move of whoever caused it. It must be in the trail.
	h.auditChange(r, "revoke", "user", u.ID, u.Username+" signed out all other sessions",
		auditSnapshot(map[string]any{"scope": "all_other_sessions"}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func formatSeconds(d time.Duration) string {
	s := int(d.Seconds())
	if s < 1 {
		s = 1
	}
	return strconv.Itoa(s)
}

func formatMinutes(d time.Duration) string {
	m := int(d.Minutes()) + 1
	if m <= 1 {
		return "etwa einer Minute"
	}
	return strconv.Itoa(m) + " Minuten"
}
