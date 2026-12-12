package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// ThrottleKey maps a client address to its throttle bucket. IPv4 (also written as
// ::ffff:a.b.c.d) stays the full address; IPv6 is cut to its /64, because one
// connection usually gets a whole /64 and can pick any number of source addresses
// from it — one full budget per address would lift every per-IP limit for IPv6
// clients (PRT-04). Unparseable values are returned unchanged.
func ThrottleKey(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	addr = addr.WithZone("").Unmap()
	if addr.Is4() {
		return addr.String()
	}
	pfx, err := addr.Prefix(64)
	if err != nil {
		return ip
	}
	return pfx.String()
}

// ThrottleIP is the throttle bucket of the request's client address (see
// ThrottleKey). Use it for every per-IP limiter key; log ClientIP instead.
func (m *Manager) ThrottleIP(r *http.Request) string { return ThrottleKey(m.ClientIP(r)) }

// KnownDeviceCookie marks a browser in which the named account has signed in
// successfully. Its only effect: password attempts for that account from this
// browser use their own account-wide throttle bucket instead of the shared one,
// so an outsider who keeps the shared bucket locked (it is keyed on the username
// alone) cannot lock the real user out of password login. The per-IP and
// username+IP limits still apply to it, and it grants no access by itself.
const KnownDeviceCookie = "parkrr_kd"

// knownDeviceMaxAge bounds how long a browser stays "known" without a new login.
const knownDeviceMaxAge = 90 * 24 * time.Hour

func (m *Manager) knownDeviceMAC(username string, exp int64) string {
	mac := hmac.New(sha256.New, m.knownDeviceKey)
	mac.Write([]byte("kd1\x00" + strings.ToLower(username) + "\x00" + strconv.FormatInt(exp, 10)))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// SetKnownDevice issues the known-device cookie for username after a successful
// login. One cookie per browser: the last account that signed in is the known one.
func (m *Manager) SetKnownDevice(w http.ResponseWriter, r *http.Request, username string) {
	exp := time.Now().Add(knownDeviceMaxAge).Unix()
	val := base64.RawURLEncoding.EncodeToString([]byte(strings.ToLower(username))) + "." +
		strconv.FormatInt(exp, 10) + "." + m.knownDeviceMAC(username, exp)
	// #nosec G124 -- HttpOnly + SameSite=Lax are set; Secure follows cookieSecure(r)
	// like the session cookie (false only for plain-HTTP local dev).
	http.SetCookie(w, &http.Cookie{
		Name:     KnownDeviceCookie,
		Value:    val,
		Path:     "/api/",
		MaxAge:   int(knownDeviceMaxAge.Seconds()),
		Expires:  time.Unix(exp, 0),
		HttpOnly: true,
		Secure:   m.cookieSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
}

// IsKnownDevice reports whether the request carries a valid, unexpired
// known-device cookie for username (compared case-insensitively).
func (m *Manager) IsKnownDevice(r *http.Request, username string) bool {
	c, err := r.Cookie(KnownDeviceCookie)
	if err != nil || c.Value == "" || len(c.Value) > 512 {
		return false
	}
	parts := strings.Split(c.Value, ".")
	if len(parts) != 3 {
		return false
	}
	name, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || !strings.EqualFold(string(name), username) {
		return false
	}
	exp, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	return hmac.Equal([]byte(parts[2]), []byte(m.knownDeviceMAC(username, exp)))
}
