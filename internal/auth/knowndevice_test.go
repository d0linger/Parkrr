package auth

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestThrottleKeyAggregatesIPv6Per64(t *testing.T) {
	cases := map[string]string{
		"192.0.2.7":                "192.0.2.7",
		"::ffff:192.0.2.7":         "192.0.2.7",
		"2001:db8:1:2:aaaa::1":     "2001:db8:1:2::/64",
		"2001:db8:1:2:ffff:ffff::": "2001:db8:1:2::/64",
		"fe80::1%eth0":             "fe80::/64",
		"not-an-ip":                "not-an-ip",
	}
	for in, want := range cases {
		if got := ThrottleKey(in); got != want {
			t.Errorf("ThrottleKey(%q) = %q, want %q", in, got, want)
		}
	}
}

func knownDeviceManager(t *testing.T) *Manager {
	t.Helper()
	m, err := NewManager(nil, SessionConfig{MaxAge: 3600}, false, false, "a-sufficiently-long-test-secret-value")
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func knownDeviceRequest(t *testing.T, m *Manager, username string) *http.Request {
	t.Helper()
	rec := httptest.NewRecorder()
	m.SetKnownDevice(rec, httptest.NewRequest(http.MethodPost, "/api/auth/login", nil), username)
	r := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	for _, c := range rec.Result().Cookies() {
		if c.Name == KnownDeviceCookie {
			if !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/api/" {
				t.Fatalf("known-device cookie attributes: %+v", c)
			}
			r.AddCookie(c)
		}
	}
	return r
}

func TestKnownDeviceCookieRoundTrip(t *testing.T) {
	m := knownDeviceManager(t)
	r := knownDeviceRequest(t, m, "Anna")
	if !m.IsKnownDevice(r, "anna") {
		t.Fatal("cookie issued for Anna not accepted for anna")
	}
	if m.IsKnownDevice(r, "bernd") {
		t.Fatal("cookie for anna accepted for another account")
	}
	other := knownDeviceManager(t)
	other.knownDeviceKey = []byte("another key")
	if other.IsKnownDevice(r, "anna") {
		t.Fatal("cookie verified with a different key")
	}
}

func TestKnownDeviceCookieRejectsTamperingAndExpiry(t *testing.T) {
	m := knownDeviceManager(t)
	r := knownDeviceRequest(t, m, "anna")
	c, _ := r.Cookie(KnownDeviceCookie)

	tampered := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	tampered.AddCookie(&http.Cookie{Name: KnownDeviceCookie, Value: c.Value + "x"})
	if m.IsKnownDevice(tampered, "anna") {
		t.Fatal("tampered MAC accepted")
	}

	past := time.Now().Add(-time.Minute).Unix()
	expired := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	expired.AddCookie(&http.Cookie{Name: KnownDeviceCookie,
		Value: "YW5uYQ." + strconv.FormatInt(past, 10) + "." + m.knownDeviceMAC("anna", past)})
	if m.IsKnownDevice(expired, "anna") {
		t.Fatal("expired cookie accepted")
	}

	none := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	if m.IsKnownDevice(none, "anna") {
		t.Fatal("request without cookie counted as known")
	}
}
