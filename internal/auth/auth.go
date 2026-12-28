// Package auth handles password hashing, session management and middleware.
package auth

import (
	"context"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"

	"github.com/preining/parkrr/internal/models"
	"github.com/preining/parkrr/internal/usermsg"
)

const (
	// SessionCookie is the name of the session cookie.
	SessionCookie = "parkrr_session"
	// CSRFCookie is the name of the CSRF token cookie (readable by JS).
	CSRFCookie = "parkrr_csrf"
	// CSRFHeader is the request header carrying the CSRF token.
	CSRFHeader = "X-CSRF-Token"
	// AccountHeader names, on every answer to a signed-in request, the account it is for.
	AccountHeader = "X-Parkrr-Account"
	// AccountParam names, in the address of a link, the account of the page it stands on.
	AccountParam = "account"
)

// ctxKey is a private type for context keys to avoid collisions.
type ctxKey int

const userCtxKey ctxKey = 0

// Manager provides authentication services backed by Postgres.
type Manager struct {
	pool           *pgxpool.Pool
	sessionMaxAge  time.Duration
	sliding        bool          // renew session expiry on activity
	absoluteMaxAge time.Duration // hard cap on total session lifetime (sliding mode)
	secureCookies  bool
	trustProxy     bool
	// trustedProxyNets, when non-empty, restricts which direct peers may set
	// forwarded headers: XFF/XFP is honored only if RemoteAddr is inside one of
	// these networks (finding SH-05). Empty = trust unconditionally (legacy).
	trustedProxyNets []*net.IPNet
	aead             cipher.AEAD
	csrfKey          []byte // HMAC key binding the CSRF token to the session
	knownDeviceKey   []byte // HMAC key of the known-device cookie (knowndevice.go)
	// require2FA requires enrollment and verified factor proof for the session.
	// Enrollment-only sessions can set up a factor, then must authenticate again.
	require2FA bool
}

// SetRequire2FA schaltet die 2FA-Pflicht ein (Betreiber-Opt-in, Hundert 41).
func (m *Manager) SetRequire2FA(on bool) { m.require2FA = on }

// twoFAExemptPrefixes: unter diesen Pfaden darf ein Konto OHNE zweiten Faktor
// weiter arbeiten — es sind genau die Wege, um einen einzurichten (2FA-Setup,
// Passkey-Registrierung), sich abzumelden oder den eigenen Zustand abzufragen.
// Alles andere ist gesperrt, sonst waere die Pflicht keine.
var twoFAExemptPrefixes = []string{"/api/auth/", "/api/passkeys"}

func twoFAExempt(path string) bool {
	for _, p := range twoFAExemptPrefixes {
		if strings.HasPrefix(path, p) {
			return true
		}
	}
	return false
}

// SessionConfig groups the session-lifetime settings for NewManager.
type SessionConfig struct {
	MaxAge         int // seconds (idle window when sliding, else absolute)
	Sliding        bool
	AbsoluteMaxAge int // seconds; hard cap when sliding
}

// NewManager constructs an auth Manager. secret is used to derive the key that
// encrypts TOTP secrets at rest.
func NewManager(pool *pgxpool.Pool, sc SessionConfig, secureCookies, trustProxy bool, secret string) (*Manager, error) {
	aead, err := newAEAD(secret)
	if err != nil {
		return nil, err
	}
	csrfSum := sha256.Sum256([]byte(secret + "\x00parkrr-csrf"))
	kdSum := sha256.Sum256([]byte(secret + "\x00parkrr-known-device"))
	return &Manager{
		pool:           pool,
		sessionMaxAge:  time.Duration(sc.MaxAge) * time.Second,
		sliding:        sc.Sliding,
		absoluteMaxAge: time.Duration(sc.AbsoluteMaxAge) * time.Second,
		secureCookies:  secureCookies,
		trustProxy:     trustProxy,
		aead:           aead,
		csrfKey:        csrfSum[:],
		knownDeviceKey: kdSum[:],
	}, nil
}

// csrfToken derives the CSRF token for a session: HMAC-SHA256(csrfKey, sessionToken).
// Because it is bound to the session token AND a server-only key, an attacker who can
// plant a CSRF cookie (cookie injection) still cannot produce a header the server will
// accept — the "signed double-submit" pattern, stronger than a plain value match.
func (m *Manager) csrfToken(sessionToken string) string {
	mac := hmac.New(sha256.New, m.csrfKey)
	mac.Write([]byte(sessionToken))
	return hex.EncodeToString(mac.Sum(nil))
}

// hashToken returns the hex SHA-256 of a raw token. Session tokens are stored
// hashed at rest so a database leak does not expose usable session cookies.
func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// SessionTokenHash is the stored form (sessions.token) of a raw session cookie.
func SessionTokenHash(raw string) string { return hashToken(raw) }

// SetTrustedProxyCIDRs parses and stores the CIDRs whose members are allowed to
// set forwarded headers. Only consulted when trustProxy is enabled. An invalid
// CIDR is a configuration error and aborts startup (fail-closed).
func (m *Manager) SetTrustedProxyCIDRs(cidrs []string) error {
	nets := make([]*net.IPNet, 0, len(cidrs))
	for _, c := range cidrs {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			return errors.New("invalid trusted-proxy CIDR " + c + ": " + err.Error())
		}
		nets = append(nets, n)
	}
	m.trustedProxyNets = nets
	return nil
}

// peerIsTrustedProxy reports whether the request's DIRECT peer (RemoteAddr) may
// have its forwarded headers honored. With NO CIDR allowlist configured it trusts
// no peer (fail-closed, H-06), so a direct-to-backend client cannot spoof forwarded
// headers; only peers inside TrustedProxyCIDRs are honored.
func (m *Manager) peerIsTrustedProxy(r *http.Request) bool {
	// Fail closed: with no CIDR allowlist, trust NO direct peer — so forwarded headers
	// from a client with direct backend access cannot spoof the client IP (finding
	// H-06). Startup already refuses TRUSTED_PROXY=true without CIDRs, so in practice
	// this guards misuse rather than the normal path.
	if len(m.trustedProxyNets) == 0 {
		return false
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return false
	}
	for _, n := range m.trustedProxyNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// ClientIP returns the best-effort client IP. Forwarded headers are only
// trusted when the app is configured to run behind a trusted reverse proxy AND
// the direct peer is within the configured proxy CIDRs (if any).
func (m *Manager) ClientIP(r *http.Request) string {
	if m.trustProxy && m.peerIsTrustedProxy(r) {
		// Join ALL X-Forwarded-For header lines: a client may send its own
		// XFF and the proxy may append its hop as a separate header field, so
		// Header.Get (first line only) would miss the proxy-added value.
		if xff := strings.Join(r.Header.Values("X-Forwarded-For"), ","); xff != "" {
			// Use the RIGHTMOST entry: that is the address our own trusted proxy
			// appended. Everything to the left is client-supplied and forgeable,
			// so keying the rate limiter off the leftmost hop would let an
			// attacker rotate X-Forwarded-For to dodge the lockout.
			parts := strings.Split(xff, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
		if xr := r.Header.Get("X-Real-IP"); xr != "" {
			return strings.TrimSpace(xr)
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// RequestIsHTTPS reports whether the original client request used HTTPS,
// honoring X-Forwarded-Proto only behind a trusted proxy.
func (m *Manager) RequestIsHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if m.trustProxy && m.peerIsTrustedProxy(r) && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		return true
	}
	return false
}

// cookieSecure decides the Secure flag for cookies on this request.
func (m *Manager) cookieSecure(r *http.Request) bool {
	return m.secureCookies || m.RequestIsHTTPS(r)
}

// HashPassword returns a bcrypt hash of the given plaintext password.
func HashPassword(password string) (string, error) {
	b, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	return string(b), err
}

// CheckPassword verifies a plaintext password against a bcrypt hash.
func CheckPassword(hash, password string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) == nil
}

// dummyHash is a valid bcrypt hash at the default cost. When a login names an
// unknown user we still compare the supplied password against this hash so the
// request spends the same time as a real bcrypt verification, denying an
// attacker a timing oracle for user enumeration. Computed once at startup.
var dummyHash = mustBcryptHash("parkrr-timing-equalizer")

func mustBcryptHash(s string) []byte {
	h, err := bcrypt.GenerateFromPassword([]byte(s), bcrypt.DefaultCost)
	if err != nil {
		panic("bcrypt init: " + err.Error())
	}
	return h
}

func randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// SessionCreatedAt returns when the request's session was created — i.e. when the
// user last authenticated with a primary factor (password or passkey login).
// Sliding renewals extend expiry but never rewrite created_at, so it is a stable
// "last strong auth" marker. Used for step-up: a sensitive account change is
// allowed without re-authentication only within a short window of this time
// (finding SH-02). ok is false when there is no valid session.
func (m *Manager) SessionCreatedAt(ctx context.Context, r *http.Request) (time.Time, bool) {
	c, err := r.Cookie(SessionCookie)
	if err != nil || c.Value == "" {
		return time.Time{}, false
	}
	var createdAt time.Time
	if err := m.pool.QueryRow(ctx,
		`SELECT created_at FROM sessions WHERE token=$1`, hashToken(c.Value)).Scan(&createdAt); err != nil {
		return time.Time{}, false
	}
	return createdAt, true
}

// Authenticate validates credentials and returns the matching user.
func (m *Manager) Authenticate(ctx context.Context, username, password string) (*models.User, error) {
	u, err := m.userByUsername(ctx, username)
	if err != nil {
		// Compare against a real hash so an unknown user costs the same time as a
		// known one (constant-time-ish; mitigates user enumeration).
		_ = bcrypt.CompareHashAndPassword(dummyHash, []byte(password))
		return nil, errors.New("invalid credentials")
	}
	if !CheckPassword(u.PasswordHash, password) {
		return nil, errors.New("invalid credentials")
	}
	// Erst NACH dem Passwortvergleich prüfen: ein früher Ausstieg würde deaktivierte
	// Konten über die Antwortzeit verraten. Die Meldung bleibt bewusst dieselbe wie
	// bei falschen Zugangsdaten (keine Kontoaufklärung).
	if u.Disabled {
		return nil, errors.New("invalid credentials")
	}
	return u, nil
}

// AuthenticateUserID re-verifies the password of a KNOWN account, looked up by
// primary key. Re-authentication of a signed-in user (step-up, password change,
// 2FA management) must use this instead of Authenticate(u.Username, ...): a
// username lookup that resolved to a different row than the session's user would
// let that other account's password unlock this one (audit AUTH-02). The
// returned user carries the verified PasswordHash, so a following write can be
// bound to exactly that credential.
func (m *Manager) AuthenticateUserID(ctx context.Context, userID int64, password string) (*models.User, error) {
	var u models.User
	err := m.pool.QueryRow(ctx,
		`SELECT id, username, email, password_hash, is_admin, role,
		        totp_secret, totp_enabled, disabled, created_at, updated_at
		 FROM users WHERE id = $1`, userID,
	).Scan(&u.ID, &u.Username, &u.Email, &u.PasswordHash, &u.IsAdmin, &u.Role,
		&u.TOTPSecret, &u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		_ = bcrypt.CompareHashAndPassword(dummyHash, []byte(password))
		return nil, errors.New("invalid credentials")
	}
	if !CheckPassword(u.PasswordHash, password) || u.Disabled {
		return nil, errors.New("invalid credentials")
	}
	return &u, nil
}

// userByUsername resolves a login name. lower(username) is unique since
// migration 075, so this matches at most one row.
func (m *Manager) userByUsername(ctx context.Context, username string) (*models.User, error) {
	var u models.User
	err := m.pool.QueryRow(ctx,
		`SELECT id, username, email, password_hash, is_admin, role,
		        totp_secret, totp_enabled, disabled, created_at, updated_at
		 FROM users WHERE lower(username) = lower($1)`, username,
	).Scan(&u.ID, &u.Username, &u.Email, &u.PasswordHash, &u.IsAdmin, &u.Role,
		&u.TOTPSecret, &u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// CreateSession issues a new session and CSRF token for the given user and
// writes them as cookies on the response.
func (m *Manager) CreateSession(ctx context.Context, w http.ResponseWriter, r *http.Request, userID int64) error {
	return m.createSession(ctx, w, r, userID, false)
}

// CreateVerifiedSession issues a session only after the caller has verified a
// TOTP/recovery code or a WebAuthn assertion with required user verification.
func (m *Manager) CreateVerifiedSession(ctx context.Context, w http.ResponseWriter, r *http.Request, userID int64) error {
	return m.createSession(ctx, w, r, userID, true)
}

// ErrCredentialChanged reports that the password a login verified was replaced
// before its session could be created.
var ErrCredentialChanged = errors.New("credential changed during login")

// CreatePasswordSession issues a session only while the user's stored password
// hash still equals passwordHash, the hash the login verified. The insert
// share-locks the user row, so it serializes with a concurrent password change:
// either the change commits first and the login gets ErrCredentialChanged, or
// the session commits first and the change's session revocation removes it.
//
// A factor-verified session is additionally bound to the TOTP secret the login
// checked: an admin 2FA reset that commits while the login is in flight clears
// that secret, so the login gets ErrCredentialChanged instead of leaving a
// factor-verified session behind (audit AUTH-04).
func (m *Manager) CreatePasswordSession(
	ctx context.Context, w http.ResponseWriter, r *http.Request, userID int64, passwordHash, totpSecret string, factorVerified bool,
) error {
	return m.issueSession(ctx, w, r,
		`INSERT INTO sessions (token, user_id, expires_at, user_agent, ip, last_seen, factor_verified)
		 SELECT $1, u.id, $3, $4, $5, now(), $6
		 FROM users u WHERE u.id = $2 AND u.password_hash = $7 AND NOT u.disabled
		   AND (NOT $6 OR (u.totp_enabled AND u.totp_secret = $8))
		 FOR SHARE`,
		userID, factorVerified, passwordHash, totpSecret)
}

// issueSession stores a new session with insert, whose parameters are the token hash,
// the user, the expiry, the capped user agent and the IP, then args. No row stored
// means the verified credential changed in between (ErrCredentialChanged).
//
// In the same transaction the session ends whose cookie the browser sends with this
// sign-in. The new cookies overwrite that one: left alone, the old session would stay
// valid until it expires, and nobody could end it from this browser any more (after a
// sign-out that was never confirmed, say). So both happen or neither does, and only
// then are cookies written. The user is locked before the session, in the order the
// disable and reset paths use.
func (m *Manager) issueSession(
	ctx context.Context, w http.ResponseWriter, r *http.Request, insert string, userID int64, args ...any,
) error {
	token, err := randomToken(32)
	if err != nil {
		return err
	}
	ua := r.UserAgent()
	if len(ua) > 300 {
		ua = ua[:300]
	}
	expires := time.Now().Add(m.sessionMaxAge)
	tx, err := m.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ct, err := tx.Exec(ctx, insert, append([]any{hashToken(token), userID, expires, ua, m.ClientIP(r)}, args...)...)
	if err != nil {
		return err
	}
	if ct.RowsAffected() != 1 {
		return ErrCredentialChanged
	}
	if _, err := endSentSession(ctx, tx, r); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	m.writeSessionCookies(w, r, token, m.csrfToken(token), expires)
	return nil
}

// CreatePasskeySession issues a factor-verified session only while the passkey
// that produced the assertion still exists and its account is not disabled. The
// insert share-locks the credential and user rows, so it serializes with an
// admin 2FA reset or a passkey deletion: either that commits first and the login
// gets ErrCredentialChanged, or the session commits first and the reset's
// session revocation removes it (audit AUTH-04).
func (m *Manager) CreatePasskeySession(
	ctx context.Context, w http.ResponseWriter, r *http.Request, userID int64, credentialID []byte,
) error {
	return m.issueSession(ctx, w, r,
		`INSERT INTO sessions (token, user_id, expires_at, user_agent, ip, last_seen, factor_verified)
		 SELECT $1, u.id, $3, $4, $5, now(), TRUE
		 FROM users u JOIN webauthn_credentials wc ON wc.user_id = u.id
		 WHERE u.id = $2 AND wc.credential_id = $6 AND NOT u.disabled
		 FOR SHARE`,
		userID, credentialID)
}

// Keep the existing session API shape; assurance is an internal, explicit input.
func (m *Manager) createSession(
	ctx context.Context, w http.ResponseWriter, r *http.Request, userID int64, factorVerified bool,
) error {
	return m.issueSession(ctx, w, r,
		`INSERT INTO sessions (token, user_id, expires_at, user_agent, ip, last_seen, factor_verified)
		 VALUES ($1, $2, $3, $4, $5, now(), $6)`,
		userID, factorVerified)
}

// writeSessionCookies sets (or refreshes) the session and CSRF cookies so they
// expire at expires. Shared by session creation and sliding renewal.
func (m *Manager) writeSessionCookies(w http.ResponseWriter, r *http.Request, token, csrf string, expires time.Time) {
	secure := m.cookieSecure(r)
	maxAge := int(time.Until(expires).Seconds())
	// #nosec G124 -- HttpOnly + SameSite=Lax are set; Secure is derived from
	// cookieSecure(r) and is true behind TLS/a trusted proxy (false only for
	// plain-HTTP local dev).
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookie,
		Value:    token,
		Path:     "/",
		Expires:  expires,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	// #nosec G124 -- the CSRF token is a double-submit value that JavaScript must
	// read to echo it back in a header, so HttpOnly is deliberately false.
	http.SetCookie(w, &http.Cookie{
		Name:     CSRFCookie,
		Value:    csrf,
		Path:     "/",
		Expires:  expires,
		MaxAge:   maxAge,
		HttpOnly: false,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// slide extends a session's expiry (and cookie lifetime) on activity, capped by
// the absolute max age. No-op unless sliding is enabled, and only renews once
// less than half the idle window remains — limiting DB writes and Set-Cookie
// churn to roughly once per half-window.
func (m *Manager) slide(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	if !m.sliding {
		return
	}
	sc, err := r.Cookie(SessionCookie)
	if err != nil || sc.Value == "" {
		return
	}
	tokenHash := hashToken(sc.Value)
	var createdAt, expiresAt time.Time
	if err := m.pool.QueryRow(ctx,
		`SELECT created_at, expires_at FROM sessions WHERE token=$1`, tokenHash).
		Scan(&createdAt, &expiresAt); err != nil {
		return
	}
	now := time.Now()
	if expiresAt.Sub(now) > m.sessionMaxAge/2 {
		return // still fresh; nothing to do
	}
	newExpiry := now.Add(m.sessionMaxAge)
	if capAt := createdAt.Add(m.absoluteMaxAge); newExpiry.After(capAt) {
		newExpiry = capAt
	}
	if !newExpiry.After(expiresAt) {
		return // at the absolute cap
	}
	ct, err := m.pool.Exec(ctx,
		`UPDATE sessions SET expires_at=$1 WHERE token=$2`, newExpiry, tokenHash)
	if err != nil || ct.RowsAffected() != 1 {
		// Ended meanwhile, by a sign-in or a new password in another tab, say. Its
		// cookies would overwrite those of the session the browser has now.
		return
	}
	m.writeSessionCookies(w, r, sc.Value, m.csrfToken(sc.Value), newExpiry)
}

// endSentSession deletes the session whose cookie the request carries, and tells whether
// there was one. db is the pool or a transaction.
func endSentSession(ctx context.Context, db interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}, r *http.Request) (bool, error) {
	c, err := r.Cookie(SessionCookie)
	if err != nil || c.Value == "" {
		return false, nil
	}
	ct, err := db.Exec(ctx, `DELETE FROM sessions WHERE token = $1`, hashToken(c.Value))
	if err != nil {
		return false, fmt.Errorf("revoke session: %w", err)
	}
	return ct.RowsAffected() == 1, nil
}

// logoutLimit bounds a sign-out, which goes on without the page. It is longer than the limit
// of the pool's connections and shorter than the 20 seconds in which a server that stops
// lets its requests and its workers finish.
const logoutLimit = 15 * time.Second

// logoutTx runs one step of a sign-out. The limit of the pool's connections is for pages
// somebody waits for; a sign-out has that of ctx (RequireLogout).
func (m *Manager) logoutTx(ctx context.Context, step func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, m.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('statement_timeout', $1, true)`,
			strconv.FormatInt(logoutLimit.Milliseconds(), 10)); err != nil {
			return fmt.Errorf("sign-out time limit: %w", err)
		}
		return step(tx)
	})
}

// DestroySession removes the current session and clears its cookies. If that session is
// gone already, the cookies stay: they open nothing any more, and by the time this answer
// arrives the browser may have those of a new sign-in or a new password in another tab,
// which it would clear instead.
func (m *Manager) DestroySession(ctx context.Context, w http.ResponseWriter, r *http.Request) error {
	if currentToken(r) == "" {
		return nil
	}
	ended := false
	err := m.logoutTx(ctx, func(tx pgx.Tx) (err error) {
		ended, err = endSentSession(ctx, tx, r)
		return err
	})
	if err != nil {
		return err // Keep the cookie so a retry can revoke the same server-side session.
	}
	if ended {
		m.clearCookie(w, SessionCookie)
		m.clearCookie(w, CSRFCookie)
	}
	return nil
}

func (m *Manager) clearCookie(w http.ResponseWriter, name string) {
	// #nosec G124 -- expiry cookie (empty value, MaxAge<0) that only deletes the
	// named cookie; attributes intentionally mirror how it was set.
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: name == SessionCookie,
		Secure:   m.secureCookies,
		SameSite: http.SameSiteLaxMode,
	})
}

// errNoSession is the answer that nobody is signed in with this cookie. Any other
// error of userFromRequest is a failed lookup, which says nothing about the session.
var errNoSession = errors.New("no valid session")

// userFromRequest looks up the user for the request's session cookie.
func (m *Manager) userFromRequest(ctx context.Context, r *http.Request) (*models.User, error) {
	c, err := r.Cookie(SessionCookie)
	if err != nil || c.Value == "" {
		return nil, fmt.Errorf("%w: no cookie", errNoSession)
	}
	tokenHash := hashToken(c.Value)
	var u models.User
	var expires time.Time
	err = m.pool.QueryRow(ctx,
		`SELECT u.id, u.username, u.email, u.password_hash, u.is_admin, u.role,
		        u.totp_secret, u.totp_enabled, u.disabled, u.created_at, u.updated_at, s.expires_at,
		        EXISTS (SELECT 1 FROM webauthn_credentials wc WHERE wc.user_id = u.id), s.factor_verified
		 FROM sessions s JOIN users u ON u.id = s.user_id
		 WHERE s.token = $1`, tokenHash,
	).Scan(&u.ID, &u.Username, &u.Email, &u.PasswordHash, &u.IsAdmin, &u.Role,
		&u.TOTPSecret, &u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.UpdatedAt, &expires, &u.HasPasskey, &u.FactorVerified)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: unknown", errNoSession)
		}
		return nil, err
	}
	// Die Sitzung wird pro Request aufgelöst, also greift eine Deaktivierung SOFORT
	// und nicht erst mit dem Ablauf der Sitzung (API-31).
	if u.Disabled {
		return nil, fmt.Errorf("%w: account disabled", errNoSession)
	}
	if time.Now().After(expires) {
		_, _ = m.pool.Exec(ctx, `DELETE FROM sessions WHERE token = $1`, tokenHash)
		return nil, fmt.Errorf("%w: expired", errNoSession)
	}
	// Touch last_seen at most once a minute: the WHERE guard lets Postgres skip
	// the write entirely on a non-match (no dirty page / WAL), turning a
	// per-request write into an occasional one.
	_, _ = m.pool.Exec(ctx,
		`UPDATE sessions SET last_seen = now()
		 WHERE token = $1 AND last_seen < now() - interval '60 seconds'`, tokenHash)
	return &u, nil
}

// currentToken returns the hashed session token for the request (matching how
// tokens are stored), or "" if there is no session cookie.
func currentToken(r *http.Request) string {
	if c, err := r.Cookie(SessionCookie); err == nil && c.Value != "" {
		return hashToken(c.Value)
	}
	return ""
}

// CleanupExpired deletes expired sessions; intended to run periodically.
func (m *Manager) CleanupExpired(ctx context.Context) error {
	_, err := m.pool.Exec(ctx, `DELETE FROM sessions WHERE expires_at < now()`)
	return err
}

// UserFrom returns the authenticated user stored in the request context.
func UserFrom(ctx context.Context) (*models.User, bool) {
	u, ok := ctx.Value(userCtxKey).(*models.User)
	return u, ok
}

// RequireLogout protects only the logout handler. A cookie still requires signed
// CSRF proof, but an expired/disabled session must remain revocable. The minimal
// user context is for auditing only; it must not authorize any other operation.
//
// A sign-out that has begun is carried through. The page gives up after eight seconds, and
// that must not call it off: whoever signed out would stay signed in on the server.
func (m *Manager) RequireLogout(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(SessionCookie)
		if err != nil || c.Value == "" {
			next.ServeHTTP(w, r)
			return
		}
		if !m.csrfOK(r) {
			writeJSONError(w, http.StatusForbidden, "invalid CSRF token")
			return
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), logoutLimit)
		defer cancel()
		r = r.WithContext(ctx)
		var u models.User
		err = m.logoutTx(ctx, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx,
				`SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
				 WHERE s.token = $1`, hashToken(c.Value)).Scan(&u.ID, &u.Username)
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			SetRequestError(r.Context(), fmt.Errorf("resolve logout session: %w", err))
			writeJSONError(w, http.StatusInternalServerError, "could not confirm logout")
			return
		}
		if err == nil {
			setRequestLogUser(r.Context(), u.Username, u.ID)
			r = r.WithContext(context.WithValue(r.Context(), userCtxKey, &u))
		}
		// Do not slide or authenticate this session. DestroySession must still
		// confirm DELETE, even after ErrNoRows, before the handler confirms the logout.
		next.ServeHTTP(w, r)
	})
}

// RequireAuth is middleware that rejects unauthenticated API requests and
// enforces CSRF on state-changing methods.
func (m *Manager) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, err := m.userFromRequest(r.Context(), r)
		if errors.Is(err, errNoSession) {
			// The code tells the app that this is certain. A 401 without it may come from a
			// gateway, or from an older version, which also said so when its lookup failed.
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": usermsg.German("not authenticated"), "code": "no_session"})
			return
		}
		if err != nil {
			// Not 401: the app takes that for the end of the session and leaves the page,
			// with everything typed there, while the database is only away for a moment.
			SetRequestError(r.Context(), fmt.Errorf("resolve session: %w", err))
			writeJSONError(w, http.StatusServiceUnavailable, "Die Datenbank antwortet gerade nicht, bitte gleich erneut versuchen")
			return
		}
		// Record who this request belongs to for the access log.
		setRequestLogUser(r.Context(), u.Username, u.ID)
		// Every answer says whose it is, a refusal too. A sign-in in another tab can replace the
		// cookie after the page looked at it; a page drops what is not for its own account.
		w.Header().Set(AccountHeader, strconv.FormatInt(u.ID, 10))
		// A link carries no header, so the page names its account in the address: a download is
		// neither served nor recorded under whoever else signed in since.
		if whose := r.URL.Query()[AccountParam]; len(whose) > 0 && whose[0] != strconv.FormatInt(u.ID, 10) {
			writeJSONError(w, http.StatusPreconditionFailed,
				"Dieser Link gehört zu einem anderen Konto als dem, das hier angemeldet ist. Bitte Parkrr neu öffnen und es dort noch einmal versuchen.")
			return
		}
		if m.require2FA {
			enrolled := u.TOTPEnabled || u.HasPasskey
			if !enrolled && !twoFAExempt(r.URL.Path) {
				writeJSONError(w, http.StatusForbidden, "2fa_enrollment_required")
				return
			}
			if enrolled && !u.FactorVerified && r.URL.Path != "/api/auth/logout" {
				// Even account/factor management is denied: a password-only
				// session must not replace an existing factor to gain assurance.
				writeJSONError(w, http.StatusForbidden, "2fa_authentication_required")
				return
			}
		}
		if isStateChanging(r.Method) && !m.csrfOK(r) {
			writeJSONError(w, http.StatusForbidden, "invalid CSRF token")
			return
		}
		// Extend the session on activity when sliding expiration is enabled.
		m.slide(r.Context(), w, r)
		ctx := context.WithValue(r.Context(), userCtxKey, u)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// RequireAdmin is middleware that additionally requires admin privileges.
func (m *Manager) RequireAdmin(next http.Handler) http.Handler {
	return m.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _ := UserFrom(r.Context())
		if u == nil || !u.IsAdmin {
			writeJSONError(w, http.StatusForbidden, "admin privileges required")
			return
		}
		next.ServeHTTP(w, r)
	}))
}

// RequireRole is middleware that requires the user to hold one of the roles.
// Admins always pass.
func (m *Manager) RequireRole(roles ...string) func(http.Handler) http.Handler {
	allowed := make(map[string]bool, len(roles))
	for _, r := range roles {
		allowed[r] = true
	}
	return func(next http.Handler) http.Handler {
		return m.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u, _ := UserFrom(r.Context())
			if u == nil || (!u.IsAdmin && !allowed[u.Role]) {
				writeJSONError(w, http.StatusForbidden, "insufficient permissions")
				return
			}
			next.ServeHTTP(w, r)
		}))
	}
}

func (m *Manager) csrfOK(r *http.Request) bool {
	// Validate the submitted header against the token derived from THIS session, not
	// merely against a matching cookie — so a planted CSRF cookie alone can't pass.
	sc, err := r.Cookie(SessionCookie)
	if err != nil || sc.Value == "" {
		return false
	}
	expected := m.csrfToken(sc.Value)
	// Constant-time compare so the match doesn't leak via response timing.
	return subtle.ConstantTimeCompare([]byte(r.Header.Get(CSRFHeader)), []byte(expected)) == 1
}

func isStateChanging(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

// ContextWithUser returns a new context containing the given user. Only for test use.
func ContextWithUser(ctx context.Context, u *models.User) context.Context {
	return context.WithValue(ctx, userCtxKey, u)
}

// systemActorCtxKey markiert einen Kontext als "von der Maschine ausgelöst".
type systemActorCtxKeyT struct{}

var systemActorCtxKey systemActorCtxKeyT

// ContextWithSystemActor markiert einen Kontext als maschinell ausgelöst, damit
// das Protokoll ihn als "system" ausweist statt als NIEMAND.
//
// Hintergrund: Hintergrundläufe, die einen echten Handler über einen
// synthetischen Request antreiben (server.StartAutoInvoice), tragen keinen
// angemeldeten Benutzer. actorFrom fand daher keinen und schrieb einen leeren
// Benutzernamen — nicht unterscheidbar von einer Handlung unbekannter Herkunft,
// während die Zusammenfassung desselben Laufs über AuditSystem korrekt
// "system" nannte. Zwei Hälften eines Laufs, verschieden zugeordnet, im
// unveränderlichen Protokoll (BAO §131).
//
// Bewusst KEIN Pseudo-Benutzer über ContextWithUser: dessen ID 0 landete sonst
// in Spalten wie invoices.created_by und verletzte deren Fremdschlüssel. Der
// maschinelle Lauf hat keinen Urheber — er hat eine Herkunft.
func ContextWithSystemActor(ctx context.Context) context.Context {
	return context.WithValue(ctx, systemActorCtxKey, true)
}

// IsSystemActor meldet, ob der Kontext mit ContextWithSystemActor markiert wurde.
func IsSystemActor(ctx context.Context) bool {
	v, _ := ctx.Value(systemActorCtxKey).(bool)
	return v
}
