//go:build integration

package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/backup"
	"github.com/preining/parkrr/internal/handlers"
	"github.com/preining/parkrr/internal/mail"
)

func TestLogoutRouteIntegration(t *testing.T) {
	pool := testPool(t)
	manager, err := auth.NewManager(pool, auth.SessionConfig{
		MaxAge: 3600, Sliding: true, AbsoluteMaxAge: 86400,
	}, false, false, "logout-integration-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	manager.SetRequire2FA(true)
	wa, err := auth.NewWebAuthnService(pool, "", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	router, h, err := New(pool, manager, wa, 0, "", false, false, false,
		"", "", "", backup.S3Config{}, mail.New(mail.Config{}), "", stop, func(func()) {})
	if err != nil {
		t.Fatal(err)
	}
	request := func(cookies []*http.Cookie) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
		for _, c := range cookies {
			r.AddCookie(c)
			if c.Name == auth.CSRFCookie {
				r.Header.Set(auth.CSRFHeader, c.Value)
			}
		}
		return r
	}
	serve := func(req *http.Request) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	newSession := func(t *testing.T) (int64, []*http.Cookie) {
		t.Helper()
		var id int64
		if err := pool.QueryRow(t.Context(),
			`INSERT INTO users (username,email,password_hash,role,is_admin)
			 VALUES ($1,'','unused','reader',false) RETURNING id`,
			fmt.Sprintf("logout-%d", time.Now().UnixNano())).Scan(&id); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, id); err != nil {
				t.Error(err)
			}
		})
		rec := httptest.NewRecorder()
		if err := manager.CreateSession(t.Context(), rec, request(nil), id); err != nil {
			t.Fatal(err)
		}
		return id, rec.Result().Cookies()
	}
	exists := func(t *testing.T, cookies []*http.Cookie) bool {
		t.Helper()
		var found bool
		if err := pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM sessions WHERE token=$1)`,
			auth.CurrentToken(request(cookies))).Scan(&found); err != nil {
			t.Fatal(err)
		}
		return found
	}
	answered := func(t *testing.T, rec *httptest.ResponseRecorder, body string) {
		t.Helper()
		if rec.Code != http.StatusOK || rec.Body.String() != body+"\n" {
			t.Fatalf("logout: want %s, got status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	// The answer says that the session is over, whether this request deleted it or it was gone
	// already. now: this one did. Only then are the cookies cleared: otherwise the browser may
	// have those of a new sign-in by the time the answer arrives.
	confirmed := func(t *testing.T, rec *httptest.ResponseRecorder, now bool) {
		t.Helper()
		answered(t, rec, `{"ended":true,"status":"ok"}`)
		cookies := rec.Result().Cookies()
		if !now {
			if len(cookies) != 0 {
				t.Fatalf("%d cookies written although no session ended", len(cookies))
			}
			return
		}
		if len(cookies) != 2 {
			t.Fatalf("want only two clearing cookies (no sliding), got %d", len(cookies))
		}
		for _, c := range cookies {
			if c.Value != "" || c.MaxAge >= 0 || (c.Name != auth.SessionCookie && c.Name != auth.CSRFCookie) {
				t.Fatal("logout refreshed a cookie instead of clearing it")
			}
		}
	}
	for _, tc := range []struct {
		name    string
		cookies []*http.Cookie
	}{
		{name: "no cookie"},
		{name: "empty cookie", cookies: []*http.Cookie{{Name: auth.SessionCookie}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			cancel() // No credential means no DB operation is needed even here.
			rec := serve(request(tc.cookies).WithContext(ctx))
			// Nothing was ended, and the page must not take this for the end of the session it meant.
			answered(t, rec, `{"status":"no_session"}`)
			if len(rec.Result().Cookies()) != 0 {
				t.Fatal("cookies written although no session ended")
			}
		})
	}
	for _, tc := range []struct {
		name  string
		state string
		csrf  string
		want  int
	}{
		{name: "valid session", want: http.StatusOK},
		{name: "expired session", state: "expired", want: http.StatusOK},
		{name: "disabled account", state: "disabled", want: http.StatusOK},
		{name: "already deleted session", state: "deleted", want: http.StatusOK},
		{name: "missing csrf", csrf: "missing", want: http.StatusForbidden},
		{name: "invalid csrf", csrf: "wrong", want: http.StatusForbidden},
		{name: "expired with invalid csrf", state: "expired", csrf: "wrong", want: http.StatusForbidden},
		{name: "disabled with invalid csrf", state: "disabled", csrf: "wrong", want: http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id, cookies := newSession(t)
			token := auth.CurrentToken(request(cookies))
			// A valid session is deliberately in the sliding window; logout must
			// never renew it or emit a positive-lifetime cookie before revocation.
			if _, err := pool.Exec(t.Context(), `UPDATE sessions SET expires_at=now()+interval '1 minute' WHERE token=$1`, token); err != nil {
				t.Fatal(err)
			}
			var setupErr error
			switch tc.state {
			case "expired":
				_, setupErr = pool.Exec(t.Context(), `UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE token=$1`, token)
			case "disabled":
				_, setupErr = pool.Exec(t.Context(), `UPDATE users SET disabled=true WHERE id=$1`, id)
			case "deleted":
				_, setupErr = pool.Exec(t.Context(), `DELETE FROM sessions WHERE token=$1`, token)
			}
			if setupErr != nil {
				t.Fatal(setupErr)
			}
			other := httptest.NewRecorder()
			if err := manager.CreateSession(t.Context(), other, request(nil), id); err != nil {
				t.Fatal(err)
			}
			req := request(cookies)
			if tc.csrf == "missing" {
				req.Header.Del(auth.CSRFHeader)
			} else if tc.csrf != "" {
				req.Header.Set(auth.CSRFHeader, tc.csrf)
			}
			rec := serve(req)
			if rec.Code != tc.want {
				t.Fatalf("status=%d want=%d: %s", rec.Code, tc.want, rec.Body.String())
			}
			if tc.want == http.StatusOK {
				confirmed(t, rec, tc.state != "deleted")
				confirmed(t, serve(request(cookies)), false) // Repeat with the old cookies.
				if tc.state == "disabled" {
					if _, err := pool.Exec(t.Context(), `UPDATE users SET disabled=false WHERE id=$1`, id); err != nil {
						t.Fatal(err)
					}
				}
				me := request(cookies)
				me.Method, me.URL.Path = http.MethodGet, "/api/auth/me"
				if serve(me).Code != http.StatusUnauthorized {
					t.Fatal("logged-out session became usable again, including after account reactivation")
				}
			} else if len(rec.Result().Cookies()) != 0 {
				t.Fatal("CSRF rejection must preserve retry cookies")
			}
			if exists(t, cookies) != (tc.want == http.StatusForbidden) {
				t.Fatal("session presence does not match confirmed/rejected logout")
			}
			if !exists(t, other.Result().Cookies()) {
				t.Fatal("logout revoked another session")
			}
			var audits int
			if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_log WHERE user_id=$1 AND action='logout'`, id).Scan(&audits); err != nil {
				t.Fatal(err)
			}
			wantAudits := 0
			if tc.want == http.StatusOK && tc.state != "deleted" {
				wantAudits = 1
			}
			if audits != wantAudits {
				t.Fatalf("logout audit count=%d want=%d", audits, wantAudits)
			}
		})
	}
	// Signing in anew ends the session this browser had, whoever's it is. A refused try does not.
	t.Run("sign-in where a session was left open", func(t *testing.T) {
		_, cookies := newSession(t)
		id, elsewhere := newSession(t)
		password := "replaces-a-session-password"
		hash, err := auth.HashPassword(password)
		if err != nil {
			t.Fatal(err)
		}
		var username string
		if err := pool.QueryRow(t.Context(), `UPDATE users SET password_hash=$1 WHERE id=$2 RETURNING username`, hash, id).Scan(&username); err != nil {
			t.Fatal(err)
		}
		signIn := func(password string, want int) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(http.MethodPost, "/api/auth/login",
				strings.NewReader(fmt.Sprintf(`{"username":%q,"password":%q}`, username, password)))
			req.Header.Set("Content-Type", "application/json")
			for _, c := range cookies {
				req.AddCookie(c)
			}
			rec := serve(req)
			if rec.Code != want {
				t.Fatalf("sign-in: status=%d want=%d: %s", rec.Code, want, rec.Body.String())
			}
			return rec
		}
		signIn("not-"+password, http.StatusUnauthorized)
		if !exists(t, cookies) {
			t.Fatal("a refused sign-in ended the session")
		}
		rec := signIn(password, http.StatusOK)
		if exists(t, cookies) {
			t.Error("the replaced session is still valid on the server")
		}
		confirmed(t, serve(request(cookies)), false) // A page that has not noticed yet signs out.
		if !exists(t, elsewhere) || !exists(t, rec.Result().Cookies()) {
			t.Error("the account's session on another device or the new one is gone")
		}
	})
	// The page gives up after eight seconds. What it asked for is carried through all the same,
	// with its entry in the audit log, and another try hears that the session is over.
	t.Run("the page is gone", func(t *testing.T) {
		id, cookies := newSession(t)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		confirmed(t, serve(request(cookies).WithContext(ctx)), true)
		if exists(t, cookies) {
			t.Fatal("the session outlived the sign-out")
		}
		confirmed(t, serve(request(cookies)), false)
		var audits int
		if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_log WHERE user_id=$1 AND action='logout'`, id).Scan(&audits); err != nil || audits != 1 {
			t.Fatalf("audit entries: %d, %v", audits, err)
		}
	})
	// Another transaction holds the session for longer than the limit of the pool's statements.
	t.Run("the database takes longer than for a page", func(t *testing.T) {
		_, cookies := newSession(t)
		cfg := pool.Config()
		cfg.ConnConfig.RuntimeParams["statement_timeout"] = "200"
		short, err := pgxpool.NewWithConfig(t.Context(), cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer short.Close()
		hasty, err := auth.NewManager(short, auth.SessionConfig{MaxAge: 3600}, false, false, "logout-integration-test-secret")
		if err != nil {
			t.Fatal(err)
		}
		tx, err := pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		if _, err := tx.Exec(t.Context(), `SELECT 1 FROM sessions WHERE token=$1 FOR UPDATE`, auth.CurrentToken(request(cookies))); err != nil {
			t.Fatal(err)
		}
		ah := &handlers.AuthHandler{Handler: h, Auth: hasty}
		rec, done := httptest.NewRecorder(), make(chan struct{})
		go func() {
			defer close(done)
			hasty.RequireLogout(http.HandlerFunc(ah.Logout)).ServeHTTP(rec, request(cookies))
		}()
		select {
		case <-done:
			t.Fatalf("answered while the session was held: %d %s", rec.Code, rec.Body.String())
		case <-time.After(time.Second):
		}
		if err := tx.Rollback(t.Context()); err != nil {
			t.Fatal(err)
		}
		<-done
		confirmed(t, rec, true)
		var limit string
		if err := short.QueryRow(t.Context(), `SHOW statement_timeout`).Scan(&limit); err != nil || limit != "200ms" {
			t.Fatalf("the pool's connection keeps another limit: %q, %v", limit, err)
		}
	})
	t.Run("lookup failure retains session and retry cookies", func(t *testing.T) {
		_, cookies := newSession(t)
		closed, err := pgxpool.NewWithConfig(t.Context(), pool.Config())
		if err != nil {
			t.Fatal(err)
		}
		closed.Close()
		away, err := auth.NewManager(closed, auth.SessionConfig{MaxAge: 3600}, false, false, "logout-integration-test-secret")
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		away.RequireLogout(http.HandlerFunc((&handlers.AuthHandler{Handler: h, Auth: away}).Logout)).ServeHTTP(rec, request(cookies))
		if rec.Code != http.StatusInternalServerError || len(rec.Result().Cookies()) != 0 || !exists(t, cookies) {
			t.Fatal("failed lookup was treated as confirmed logout")
		}
		confirmed(t, serve(request(cookies)), true)
	})
	t.Run("delete failure after successful lookup retains session", func(t *testing.T) {
		id, cookies := newSession(t)
		ah := &handlers.AuthHandler{Handler: h, Auth: manager}
		logCtx := auth.WithRequestLog(t.Context())
		// Inject cancellation at the boundary after the real middleware lookup,
		// before the real handler's DELETE. No schema mutation or fake DB result.
		failing := manager.RequireLogout(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if u, ok := auth.UserFrom(r.Context()); !ok || u.ID != id {
				t.Fatal("failure injection must follow a successful actor lookup")
			}
			ctx, cancel := context.WithCancel(r.Context())
			cancel()
			ah.Logout(w, r.WithContext(ctx))
		}))
		rec := httptest.NewRecorder()
		failing.ServeHTTP(rec, request(cookies).WithContext(logCtx))
		if rec.Code != http.StatusInternalServerError || len(rec.Result().Cookies()) != 0 || !exists(t, cookies) {
			t.Fatal("failed DELETE was treated as confirmed logout")
		}
		if auth.RequestError(logCtx) == nil {
			t.Fatal("DELETE failure was not attached to the request log")
		}
		confirmed(t, serve(request(cookies)), true)
	})
}
