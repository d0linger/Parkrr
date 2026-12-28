package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/database"
)

// TestCSRFOK covers the signed double-submit check in isolation (no DB): the header
// must equal HMAC(csrfKey, session token) — a matching cookie alone is not enough,
// and the session cookie must be present. csrfToken is deterministic even with a nil
// key, so a bare Manager suffices.
func TestCSRFOK(t *testing.T) {
	m := &Manager{}
	const token = "session-token-abcdef"
	valid := m.csrfToken(token)
	cases := []struct {
		name       string
		hdr        string
		sessCookie string // "" = no session cookie
		want       bool
	}{
		{name: "valid signed token", hdr: valid, sessCookie: token, want: true},
		{name: "wrong header", hdr: "deadbeef", sessCookie: token, want: false},
		{name: "empty header", hdr: "", sessCookie: token, want: false},
		{name: "no session cookie", hdr: valid, sessCookie: "", want: false},
		{name: "token for a different session", hdr: m.csrfToken("other-token"), sessCookie: token, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/api/x", nil)
			if tc.sessCookie != "" {
				r.AddCookie(&http.Cookie{Name: SessionCookie, Value: tc.sessCookie})
			}
			if tc.hdr != "" {
				r.Header.Set(CSRFHeader, tc.hdr)
			}
			if got := m.csrfOK(r); got != tc.want {
				t.Errorf("csrfOK = %v, want %v", got, tc.want)
			}
		})
	}
}

func testAuthManager(t *testing.T) (*Manager, *pgxpool.Pool) {
	t.Helper()
	url := os.Getenv("PARKRR_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("PARKRR_TEST_DATABASE_URL not set; skipping auth middleware integration test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := database.Connect(ctx, url)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	if err := database.Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("migrate: %v", err)
	}
	m, err := NewManager(pool, SessionConfig{MaxAge: 3600}, false, false, "a-sufficiently-long-test-secret")
	if err != nil {
		pool.Close()
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE username LIKE 'mwtest-%'`)
		pool.Close()
	})
	return m, pool
}

func mkAuthUser(t *testing.T, pool *pgxpool.Pool, role string, admin bool) int64 {
	t.Helper()
	var id int64
	uname := "mwtest-" + role + "-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	if err := pool.QueryRow(context.Background(),
		`INSERT INTO users (username, email, password_hash, role, is_admin) VALUES ($1,'','x',$2,$3) RETURNING id`,
		uname, role, admin).Scan(&id); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	return id
}

// sessionCookies creates a real session for userID and returns its cookies.
func sessionCookies(t *testing.T, m *Manager, userID int64) []*http.Cookie {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	if err := m.CreateSession(context.Background(), rec, req, userID); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	return rec.Result().Cookies()
}

func withCookies(req *http.Request, cookies []*http.Cookie) *http.Request {
	for _, c := range cookies {
		req.AddCookie(c)
	}
	return req
}

func csrfValue(cookies []*http.Cookie) string {
	for _, c := range cookies {
		if c.Name == CSRFCookie {
			return c.Value
		}
	}
	return ""
}

// ok200 is a trivial next-handler that proves the middleware let the request through.
func ok200() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
}

func TestRequireAuth(t *testing.T) {
	m, pool := testAuthManager(t)
	uid := mkAuthUser(t, pool, "editor", false)
	cookies := sessionCookies(t, m, uid)
	h := m.RequireAuth(ok200())

	// Anonymous GET → 401.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/x", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("anonymous GET: want 401, got %d", rec.Code)
	}

	// Valid session GET → 200.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, withCookies(httptest.NewRequest(http.MethodGet, "/api/x", nil), cookies))
	if rec.Code != http.StatusOK {
		t.Errorf("authed GET: want 200, got %d", rec.Code)
	}

	// State-changing without CSRF header → 403, which says whose session refused it.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, withCookies(httptest.NewRequest(http.MethodPost, "/api/x", nil), cookies))
	if rec.Code != http.StatusForbidden {
		t.Errorf("authed POST without CSRF: want 403, got %d", rec.Code)
	}
	if got := rec.Header().Get(AccountHeader); got != strconv.FormatInt(uid, 10) {
		t.Errorf("authed POST without CSRF: for account %q, want %d", got, uid)
	}

	// State-changing WITH matching CSRF header → 200.
	rec = httptest.NewRecorder()
	req := withCookies(httptest.NewRequest(http.MethodPost, "/api/x", nil), cookies)
	req.Header.Set(CSRFHeader, csrfValue(cookies))
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("authed POST with CSRF: want 200, got %d", rec.Code)
	}
}

// A download is a link, which the browser follows under whoever is signed in by then. One that
// names another account is refused before anything is served, recorded or prolonged.
func TestRequireAuthLinkOfAnotherAccount(t *testing.T) {
	m, pool := testAuthManager(t)
	m.sliding = true
	uid := mkAuthUser(t, pool, "editor", false)
	cookies := sessionCookies(t, m, uid)
	if _, err := pool.Exec(t.Context(), `UPDATE sessions SET expires_at = now() + interval '1 minute' WHERE user_id = $1`, uid); err != nil {
		t.Fatal(err)
	}
	own := strconv.FormatInt(uid, 10)
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"?account=" + strconv.FormatInt(uid+1, 10), http.StatusPreconditionFailed},
		{"?account=", http.StatusPreconditionFailed},
		{"?year=2026&account=" + own, http.StatusOK},
		{"", http.StatusOK},
	} {
		reached := false
		h := m.RequireAuth(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, withCookies(httptest.NewRequest(http.MethodGet, "/api/export/invoices"+tc.query, nil), cookies))
		if rec.Code != tc.want || reached != (tc.want == http.StatusOK) {
			t.Errorf("%q: status %d (want %d), handler reached: %v", tc.query, rec.Code, tc.want, reached)
		}
		if got := rec.Header().Get(AccountHeader); got != own {
			t.Errorf("%q: for account %q, want %s", tc.query, got, own)
		}
		if tc.want != http.StatusOK && len(rec.Result().Cookies()) != 0 {
			t.Errorf("%q: a refused link prolonged the session", tc.query)
		}
	}
}

// Only a lookup that worked can say that nobody is signed in. The app leaves the page on
// 401, so a database that is away for a moment must answer something else.
func TestRequireAuthFailedLookupIsNoSignOut(t *testing.T) {
	m, pool := testAuthManager(t)
	editor := mkAuthUser(t, pool, "editor", false)
	cookies := sessionCookies(t, m, editor)
	unknown := []*http.Cookie{{Name: SessionCookie, Value: "nobody-was-ever-given-this"}}
	expired := sessionCookies(t, m, mkAuthUser(t, pool, "reader", false))
	for _, c := range expired {
		if c.Name == SessionCookie {
			if _, err := pool.Exec(t.Context(), `UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE token = $1`, hashToken(c.Value)); err != nil {
				t.Fatal(err)
			}
		}
	}
	away, err := pgxpool.NewWithConfig(t.Context(), pool.Config())
	if err != nil {
		t.Fatal(err)
	}
	away.Close()
	broken, err := NewManager(away, SessionConfig{MaxAge: 3600}, false, false, "a-sufficiently-long-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		m       *Manager
		cookies []*http.Cookie
		want    int
		cause   bool
	}{
		{"signed in", m, cookies, http.StatusOK, false},
		{"no cookie", m, nil, http.StatusUnauthorized, false},
		{"unknown session", m, unknown, http.StatusUnauthorized, false},
		{"expired session", m, expired, http.StatusUnauthorized, false},
		{"signed in, database away", broken, cookies, http.StatusServiceUnavailable, true},
		{"no cookie, database away", broken, nil, http.StatusUnauthorized, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reached := false
			h := tc.m.RequireAuth(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
			req := withCookies(httptest.NewRequest(http.MethodGet, "/api/auth/me", nil), tc.cookies)
			req = req.WithContext(WithRequestLog(req.Context()))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want || reached != (tc.want == http.StatusOK) {
				t.Errorf("status %d (want %d), handler reached: %v", rec.Code, tc.want, reached)
			}
			if said := strings.Contains(rec.Body.String(), `"code":"no_session"`); said != (tc.want == http.StatusUnauthorized) {
				t.Errorf("says for certain that nobody is signed in: %v, body %s", said, rec.Body)
			}
			whose := ""
			if tc.want == http.StatusOK {
				whose = strconv.FormatInt(editor, 10)
			}
			if got := rec.Header().Get(AccountHeader); got != whose {
				t.Errorf("for account %q, want %q", got, whose)
			}
			if err := RequestError(req.Context()); (err != nil) != tc.cause {
				t.Errorf("cause for the log: %v", err)
			}
		})
	}
}

func TestRequireAdminAndRole(t *testing.T) {
	m, pool := testAuthManager(t)
	admin := sessionCookies(t, m, mkAuthUser(t, pool, "admin", true))
	editor := sessionCookies(t, m, mkAuthUser(t, pool, "editor", false))
	reader := sessionCookies(t, m, mkAuthUser(t, pool, "reader", false))

	// RequireAdmin: admin passes, editor 403, anonymous 401.
	adminH := m.RequireAdmin(ok200())
	check := func(name string, h http.Handler, cookies []*http.Cookie, want int) {
		rec := httptest.NewRecorder()
		var req *http.Request
		if cookies == nil {
			req = httptest.NewRequest(http.MethodGet, "/api/x", nil)
		} else {
			req = withCookies(httptest.NewRequest(http.MethodGet, "/api/x", nil), cookies)
		}
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s: want %d, got %d", name, want, rec.Code)
		}
	}
	check("admin→admin", adminH, admin, http.StatusOK)
	check("editor→admin", adminH, editor, http.StatusForbidden)
	check("anon→admin", adminH, nil, http.StatusUnauthorized)

	// RequireRole(editor): editor passes, reader 403, admin passes (admins always).
	roleH := m.RequireRole("editor")(ok200())
	check("editor→editorRole", roleH, editor, http.StatusOK)
	check("reader→editorRole", roleH, reader, http.StatusForbidden)
	check("admin→editorRole", roleH, admin, http.StatusOK)
}
