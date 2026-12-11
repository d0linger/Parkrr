package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/preining/parkrr/internal/auth"
)

// Security headers sit outside the rate limiter: a 429 carries them too.
func TestRateLimitedResponseCarriesSecurityHeaders(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /x", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	stop := make(chan struct{})
	defer close(stop)
	h := buildChain(&auth.Manager{}, mux, 1, stop)
	var last *httptest.ResponseRecorder
	for i := 0; i < 5; i++ {
		last = httptest.NewRecorder()
		h.ServeHTTP(last, httptest.NewRequest(http.MethodGet, "/x", nil))
	}
	if last.Code != http.StatusTooManyRequests {
		t.Fatalf("expected the limiter to answer 429, got %d", last.Code)
	}
	for _, name := range []string{"X-Content-Type-Options", "X-Frame-Options", "Content-Security-Policy", "Referrer-Policy"} {
		if last.Header().Get(name) == "" {
			t.Errorf("429 response lacks %s", name)
		}
	}
}

func TestLogPathRedactsRestoreStatusID(t *testing.T) {
	if got := logPath("/api/restore/status/0123456789abcdef0123456789abcdef"); got != "/api/restore/status/[redacted]" {
		t.Fatalf("restore job id logged: %q", got)
	}
}

func TestWrapStandaloneAddsHeaders(t *testing.T) {
	h := WrapStandalone(&auth.Manager{}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/restore/status/x", nil))
	if rec.Header().Get("X-Frame-Options") != "DENY" || rec.Header().Get("X-Request-ID") == "" {
		t.Fatalf("standalone route lacks security headers or request id: %v", rec.Header())
	}
}
