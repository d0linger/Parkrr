package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// A request of another tab may be renewing the session at the very moment it ends. It
// must not write that one's cookies then: they would overwrite the new session's, and
// the browser would be signed out right after signing in.
func TestSlidingRenewsOnlyASessionThatIsStillThere(t *testing.T) {
	_, pool := testAuthManager(t)
	m, err := NewManager(pool, SessionConfig{MaxAge: 3600, Sliding: true, AbsoluteMaxAge: 86400}, false, false, "a-sufficiently-long-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	// due creates a session a request would renew, since less than half of its time is left.
	due := func(t *testing.T) *http.Request {
		t.Helper()
		req := withCookies(httptest.NewRequest(http.MethodGet, "/", nil), sessionCookies(t, m, mkAuthUser(t, pool, "editor", false)))
		if _, err := pool.Exec(t.Context(), `UPDATE sessions SET expires_at = now() + interval '10 minutes' WHERE token=$1`, CurrentToken(req)); err != nil {
			t.Fatal(err)
		}
		return req
	}
	renew := func(t *testing.T, req *http.Request) []*http.Cookie {
		rec := httptest.NewRecorder()
		m.slide(t.Context(), rec, req)
		return rec.Result().Cookies()
	}
	t.Run("still there", func(t *testing.T) {
		if n := len(renew(t, due(t))); n != 2 {
			t.Errorf("%d cookies written, want the session's and its CSRF token", n)
		}
	})
	t.Run("ended in that moment", func(t *testing.T) {
		req := due(t)
		tx, err := pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		if ended, err := endSentSession(t.Context(), tx, req); err != nil || !ended {
			t.Fatal(ended, err)
		}
		var ending int
		if err := tx.QueryRow(t.Context(), `SELECT pg_backend_pid()`).Scan(&ending); err != nil {
			t.Fatal(err)
		}
		written := make(chan []*http.Cookie, 1)
		go func() { written <- renew(t, req) }()
		// The renewal has read the session, which is still visible to it, and now waits for its row.
		for waiting, until := false, time.Now().Add(20*time.Second); !waiting; {
			if err := pool.QueryRow(t.Context(),
				`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))`, ending).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			if time.Now().After(until) {
				t.Fatal("the renewal does not wait for the session being ended")
			}
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		if cookies := <-written; len(cookies) != 0 {
			t.Errorf("%d cookies of the ended session written", len(cookies))
		}
	})
}

// The new cookies overwrite the old ones, so whoever signs in ends the session this
// browser had, on the server too. It is the only one: the same account's session on
// another device goes on.
func TestSignInEndsTheSessionItReplaces(t *testing.T) {
	m, pool := testAuthManager(t)
	// The same on connections that do not wait for a row somebody else holds.
	cfg := pool.Config()
	cfg.ConnConfig.RuntimeParams["lock_timeout"] = "200ms"
	impatient, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(impatient.Close)
	hurried, err := NewManager(impatient, SessionConfig{MaxAge: 3600}, false, false, "a-sufficiently-long-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	credential := []byte("replaces-a-session")
	ways := map[string]func(ctx context.Context, m *Manager, w http.ResponseWriter, r *http.Request, id int64) error{
		"password": func(ctx context.Context, m *Manager, w http.ResponseWriter, r *http.Request, id int64) error {
			return m.CreatePasswordSession(ctx, w, r, id, "x", "", false)
		},
		"passkey": func(ctx context.Context, m *Manager, w http.ResponseWriter, r *http.Request, id int64) error {
			return m.CreatePasskeySession(ctx, w, r, id, credential)
		},
		"verified": func(ctx context.Context, m *Manager, w http.ResponseWriter, r *http.Request, id int64) error {
			return m.CreateVerifiedSession(ctx, w, r, id)
		},
	}
	enroll := func(t *testing.T, id int64) {
		t.Helper()
		if _, err := pool.Exec(t.Context(),
			`INSERT INTO webauthn_credentials(user_id,credential_id,public_key,name) VALUES($1,$2,$3,'test')
			 ON CONFLICT (credential_id) DO UPDATE SET user_id = EXCLUDED.user_id`, id, credential, []byte("key")); err != nil {
			t.Fatal(err)
		}
	}
	sending := func(cookies []*http.Cookie) *http.Request {
		return withCookies(httptest.NewRequest(http.MethodPost, "/login", nil), cookies)
	}
	alive := func(cookies []*http.Cookie) (int64, bool) {
		u, err := m.userFromRequest(t.Context(), withCookies(httptest.NewRequest(http.MethodGet, "/", nil), cookies))
		if err != nil {
			if !errors.Is(err, errNoSession) {
				t.Fatal(err)
			}
			return 0, false
		}
		return u.ID, true
	}
	for name, signIn := range ways {
		for _, same := range []bool{false, true} {
			who := "another account"
			if same {
				who = "the same account"
			}
			t.Run(name+", "+who, func(t *testing.T) {
				before := mkAuthUser(t, pool, "editor", false)
				id := before
				if !same {
					id = mkAuthUser(t, pool, "reader", false)
				}
				enroll(t, id)
				replaced, elsewhere := sessionCookies(t, m, before), sessionCookies(t, m, before)
				rec := httptest.NewRecorder()
				if err := signIn(t.Context(), m, rec, sending(replaced), id); err != nil {
					t.Fatal(err)
				}
				if _, ok := alive(replaced); ok {
					t.Error("the replaced session is still valid")
				}
				if got, ok := alive(rec.Result().Cookies()); !ok || got != id {
					t.Errorf("the new session belongs to %d (valid %v), want %d", got, ok, id)
				}
				if got, ok := alive(elsewhere); !ok || got != before {
					t.Error("a session of another device ended too")
				}
			})
		}
		// A sign-in refused at the last moment, since the credential just checked is gone, ends nothing.
		t.Run(name+", refused at the last moment", func(t *testing.T) {
			if name == "verified" {
				t.Skip("not bound to a credential")
			}
			old, id := sessionCookies(t, m, mkAuthUser(t, pool, "editor", false)), mkAuthUser(t, pool, "reader", false)
			enroll(t, id)
			if _, err := pool.Exec(t.Context(), `UPDATE users SET password_hash='changed', disabled=true WHERE id=$1`, id); err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			if err := signIn(t.Context(), m, rec, sending(old), id); !errors.Is(err, ErrCredentialChanged) {
				t.Errorf("want ErrCredentialChanged, got %v", err)
			}
			if n := len(rec.Result().Cookies()); n != 0 {
				t.Errorf("%d cookies written", n)
			}
			if _, ok := alive(old); !ok {
				t.Error("the old session is gone")
			}
		})
		// If the old one cannot be ended, there is no new one either: the browser keeps the cookie that ends it.
		t.Run(name+", the old one cannot be ended", func(t *testing.T) {
			id := mkAuthUser(t, pool, "editor", false)
			enroll(t, id)
			old := sessionCookies(t, m, id)
			tx, err := pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			if _, err := tx.Exec(t.Context(), `SELECT 1 FROM sessions WHERE token=$1 FOR UPDATE`, CurrentToken(sending(old))); err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			if err := signIn(t.Context(), hurried, rec, sending(old), id); err == nil {
				t.Error("signed in although the old session could not be ended")
			}
			if n := len(rec.Result().Cookies()); n != 0 {
				t.Errorf("%d cookies written", n)
			}
			if _, ok := alive(old); !ok {
				t.Error("the old session is gone")
			}
			var n int
			if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM sessions WHERE user_id=$1`, id).Scan(&n); err != nil || n != 1 {
				t.Errorf("%d sessions left (%v), want the old one only", n, err)
			}
		})
	}
}

func TestRotateSessionPreservesAssurance(t *testing.T) {
	for _, verified := range []bool{false, true} {
		name := "unverified"
		if verified {
			name = "verified"
		}
		t.Run(name, func(t *testing.T) {
			m, pool := testAuthManager(t)
			id := mkAuthUser(t, pool, "editor", false)
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			if err := m.createSession(t.Context(), rec, req, id, verified); err != nil {
				t.Fatal(err)
			}
			req = withCookies(req, rec.Result().Cookies())
			u, err := m.userFromRequest(t.Context(), req)
			if err != nil {
				t.Fatal(err)
			}
			ctx := ContextWithUser(t.Context(), u)
			rotated := httptest.NewRecorder()
			if err := m.RotateSession(ctx, rotated, req, id); err != nil {
				t.Fatal(err)
			}
			next := withCookies(httptest.NewRequest(http.MethodGet, "/", nil), rotated.Result().Cookies())
			got, err := m.userFromRequest(t.Context(), next)
			if err != nil {
				t.Fatal(err)
			}
			if got.FactorVerified != verified {
				t.Fatalf("assurance changed: got %v", got.FactorVerified)
			}
			if _, err := m.userFromRequest(t.Context(), req); err == nil {
				t.Fatal("old session survived rotation")
			}
		})
	}
}
