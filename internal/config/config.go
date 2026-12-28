// Package config loads runtime configuration from environment variables.
package config

import (
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// DefaultTaxExportMaxReceiptBytes leaves headroom in the hardened 32 MiB /tmp volume.
const DefaultTaxExportMaxReceiptBytes int64 = 24 << 20

// Config holds all runtime configuration for the application.
type Config struct {
	// HTTP
	ListenAddr string

	// Database
	DatabaseURL             string
	RequestDatabaseUser     string
	MaintenanceDatabaseURL  string
	RequireRestrictedDBRole bool

	// Admin bootstrap (created/updated on startup from env)
	AdminUsername      string
	AdminEmail         string
	AdminPassword      string
	AdminPasswordForce bool // re-apply AdminPassword on every boot (default false: don't clobber a UI change)

	// Security
	SessionSecret         string
	SessionMaxAge         int  // seconds (idle window when sliding; else absolute)
	SessionSliding        bool // renew expiry on activity (re-login only after inactivity)
	SessionAbsoluteMaxAge int  // seconds; hard cap on a session's total lifetime
	SecureCookies         bool // force the Secure flag on cookies (default true; set false only for plain-HTTP dev)
	TrustedProxies        bool
	// When TrustedProxies is on, forwarded headers (X-Forwarded-For/-Proto) are
	// honored only if the direct peer's IP falls inside one of these CIDRs. Empty
	// keeps the legacy behavior of trusting the headers unconditionally (a startup
	// warning is emitted in that case). e.g. "10.0.0.0/8,127.0.0.1/32".
	TrustedProxyCIDRs []string
	RateLimitPerMin   int // general per-IP request budget (0 = disabled)

	// WebAuthn / passkeys (feature-flagged: enabled only when RPID is set)
	WebAuthnRPID           string   // Relying Party ID = the site's registrable domain
	WebAuthnRPDisplayName  string   // human-readable name shown by the authenticator
	WebAuthnOrigins        []string // allowed origins, e.g. https://parkrr.example.com
	WebAuthnSuspendOnClone bool     // on a WebAuthn clone warning, delete the offending credential (force re-enroll); default off = audit only

	// Observability & data lifecycle
	MetricsToken       string // Bearer token required to scrape /metrics ("" = open)
	MetricsRequireAuth bool   // when true and MetricsToken is empty, /metrics is disabled (fail closed) instead of served open
	AuditRetentionDays int    // prune audit entries older than N days (0 = disables this window only; see AuditRetentionShortDays)
	// AuditRetentionShortDays ages out auth/ops noise (logins, backups, reminders,
	// imports) earlier than the long window. 0 disables the short tier.
	AuditRetentionShortDays int

	// Account security
	CheckBreachedPasswords          bool // check new passwords against the HIBP range API
	CheckBreachedBootstrapPasswords bool // explicit opt-in for the new startup-time HIBP lookup
	FailClosedOnBreach              bool // if the HIBP check is unavailable, reject the password (default false = allow)

	// Backup (encrypted pg_dump). Enabled only when BackupKey is set. The
	// schedule and retention are stored in the DB (backup_settings) and edited in
	// the Backup tab, not via env.
	BackupKey string // AES-256-GCM passphrase (separate from SessionSecret)
	BackupDir string // if set, scheduled backups are written here
	// BrowserRestore enables the coordinated maintenance workflow. It defaults to
	// false so an upgrade cannot introduce a new destructive remote operation until
	// the operator has explicitly accepted it.
	BrowserRestore bool

	// E-mail (SMTP). Disabled when SMTPHost is empty. Used for payment reminders.
	SMTPHost     string
	SMTPPort     int
	SMTPUsername string
	SMTPPassword string
	SMTPFrom     string // envelope/header From address
	SMTPFromName string // optional display name
	SMTPTLS      string // "starttls" (default) | "tls" (implicit) | "none"

	// AlertEmail bekommt Betriebsalarme (derzeit: fehlgeschlagene geplante
	// Backups). Leer = kein Versand; der Fehlschlag steht dann weiterhin im Log,
	// im Änderungsprotokoll und auf der Backup-Kachel. Bewusst getrennt von den
	// Empfängern der Zahlungserinnerungen: das ist Post an den BETREIBER, nicht an
	// Kunden, und sie darf nicht mit einer Kundenliste vermischt werden (Hundert 04).
	AlertEmail []string

	// PublicBaseURL is the externally reachable base URL (e.g.
	// https://parkrr.example.com), used to build links inside outgoing e-mail.
	PublicBaseURL string

	// Require2FA erzwingt einen zweiten Faktor (TOTP oder Passkey) für jeden
	// Zugriff jenseits der Einrichtung. Opt-in, Default aus: Bestandsinstallationen
	// ändern ihr Verhalten nicht, bis der Betreiber es einschaltet (Hundert 41).
	Require2FA bool

	// AutoInvoiceCron plant den automatischen Rechnungslauf (5-Feld-Cron, z. B.
	// "0 6 1 * *" = monatlich am 1. um 06:00). LEER = AUS (Default): kein Automat
	// erzeugt Rechnungen, solange der Betreiber es nicht ausdrücklich einschaltet
	// (Hundert 16). Der Lauf nutzt denselben Pfad wie der "+ Rechnung"-Knopf.
	AutoInvoiceCron string

	// TaxWritesEnabled opts into tax-ledger mutations. Reports and exports remain
	// available when false; activation is an operator decision, never a UI setting.
	TaxWritesEnabled bool

	// TaxExportMaxReceiptBytes bounds receipt spooling; validated once at startup.
	TaxExportMaxReceiptBytes int64

	// PasskeyOnly schaltet den Passwort-Login ab: Anmeldung nur noch per Passkey
	// (Hundert 42). Verlangt eingerichtetes WebAuthn (PARKRR_WEBAUTHN_RP_ID),
	// sonst bricht der Start ab — eine Installation ohne einen einzigen
	// Anmeldeweg wäre unrettbar ausgesperrt.
	PasskeyOnly bool

	// TimeZone ist die GESCHÄFTSZEITZONE: die Zone, in der "heute", "dieser Monat"
	// und die Tagesgrenzen des Änderungsprotokolls gemeint sind (IANA-Name, etwa
	// "Europe/Vienna"). Leer = time.Local, also das, was TZ gesetzt hat, sonst UTC —
	// unverändertes Verhalten (Hundert 13).
	//
	// Warum das nicht egal ist: ein Container läuft üblicherweise in UTC. Zwischen
	// 00:00 und 02:00 Wiener Zeit ist in UTC noch gestern. Eine um 00:30 erfasste
	// Zahlung bekäme dann das Datum von gestern, eine Rechnung liefe eine Periode
	// zu kurz, und ein Eintrag im Änderungsprotokoll wäre unter dem gestrigen
	// Kalendertag zu suchen.
	TimeZone string

	// Location ist TimeZone bereits geparst — nie nil. Load PRUEFT den Namen nur;
	// gesetzt wird die Prozesszone in main, damit der Seiteneffekt dort steht, wo
	// man ihn sucht, und "Konfiguration laden" nichts am Prozess veraendert.
	Location *time.Location

	// S3-compatible off-site backup target (optional).
	S3Endpoint  string
	S3Bucket    string
	S3AccessKey string
	S3SecretKey string
	S3Region    string
	S3Prefix    string
	S3UseSSL    bool
}

// Load reads configuration from the environment, applying sensible defaults.
func Load() (*Config, error) {
	cfg := &Config{
		ListenAddr:            getenv("PARKRR_LISTEN_ADDR", ":8080"),
		DatabaseURL:           os.Getenv("PARKRR_DATABASE_URL"),
		AdminUsername:         getenv("PARKRR_ADMIN_USERNAME", "admin"),
		AdminEmail:            getenv("PARKRR_ADMIN_EMAIL", "admin@example.com"),
		AdminPassword:         os.Getenv("PARKRR_ADMIN_PASSWORD"),
		AdminPasswordForce:    getenvBool("PARKRR_ADMIN_PASSWORD_FORCE", false),
		SessionSecret:         os.Getenv("PARKRR_SESSION_SECRET"),
		SessionMaxAge:         getenvInt("PARKRR_SESSION_MAX_AGE", 60*60*24*7),
		SessionSliding:        getenvBool("PARKRR_SESSION_SLIDING", false),
		SessionAbsoluteMaxAge: getenvInt("PARKRR_SESSION_ABSOLUTE_MAX_AGE", 60*60*24*90),
		SecureCookies:         getenvBool("PARKRR_SECURE_COOKIES", true),
		TrustedProxies:        getenvBool("PARKRR_TRUSTED_PROXY", false),
		TrustedProxyCIDRs:     splitList(os.Getenv("PARKRR_TRUSTED_PROXY_CIDRS")),
		RateLimitPerMin:       getenvInt("PARKRR_RATE_LIMIT_PER_MIN", 600),

		WebAuthnRPID:           getenv("PARKRR_WEBAUTHN_RP_ID", ""),
		WebAuthnRPDisplayName:  getenv("PARKRR_WEBAUTHN_RP_NAME", "Parkrr"),
		WebAuthnOrigins:        splitList(os.Getenv("PARKRR_WEBAUTHN_ORIGINS")),
		WebAuthnSuspendOnClone: getenvBool("PARKRR_WEBAUTHN_SUSPEND_ON_CLONE", false),

		MetricsToken: getenv("PARKRR_METRICS_TOKEN", ""),
		// Fail closed like the Compose files: anonymous /metrics only on an explicit
		// PARKRR_METRICS_REQUIRE_AUTH=false (only if nothing but Prometheus reaches the port).
		MetricsRequireAuth: getenvBool("PARKRR_METRICS_REQUIRE_AUTH", true),
		// Default to the 7-year BAO §132 retention window; money-trail rows
		// (invoice/payment/billing) are never pruned regardless (see PruneAuditLog).
		AuditRetentionDays: getenvInt("PARKRR_AUDIT_RETENTION_DAYS", 2555),
		// Auth/ops noise does not need the 7-year window; business changes still do.
		AuditRetentionShortDays: getenvInt("PARKRR_AUDIT_RETENTION_SHORT_DAYS", 365),

		CheckBreachedPasswords:          getenvBool("PARKRR_CHECK_BREACHED_PASSWORDS", true),
		CheckBreachedBootstrapPasswords: getenvBool("PARKRR_CHECK_BREACHED_BOOTSTRAP_PASSWORDS", false),
		FailClosedOnBreach:              getenvBool("PARKRR_BREACH_CHECK_FAIL_CLOSED", false),

		BackupKey:      os.Getenv("PARKRR_BACKUP_KEY"),
		BackupDir:      os.Getenv("PARKRR_BACKUP_DIR"),
		BrowserRestore: getenvBool("PARKRR_BROWSER_RESTORE", false),

		SMTPHost:         os.Getenv("PARKRR_SMTP_HOST"),
		SMTPPort:         getenvInt("PARKRR_SMTP_PORT", 587),
		SMTPUsername:     os.Getenv("PARKRR_SMTP_USERNAME"),
		SMTPPassword:     os.Getenv("PARKRR_SMTP_PASSWORD"),
		SMTPFrom:         os.Getenv("PARKRR_SMTP_FROM"),
		SMTPFromName:     getenv("PARKRR_SMTP_FROM_NAME", "Parkrr"),
		SMTPTLS:          getenv("PARKRR_SMTP_TLS", "starttls"),
		AlertEmail:       splitList(os.Getenv("PARKRR_ALERT_EMAIL")),
		Require2FA:       getenvBool("PARKRR_REQUIRE_2FA", false),
		PasskeyOnly:      getenvBool("PARKRR_PASSKEY_ONLY", false),
		AutoInvoiceCron:  os.Getenv("PARKRR_AUTO_INVOICE_CRON"),
		TaxWritesEnabled: getenvBool("PARKRR_TAX_WRITES_ENABLED", false),
		PublicBaseURL:    os.Getenv("PARKRR_PUBLIC_BASE_URL"),
		TimeZone:         os.Getenv("PARKRR_TIMEZONE"),

		S3Endpoint:  os.Getenv("PARKRR_S3_ENDPOINT"),
		S3Bucket:    os.Getenv("PARKRR_S3_BUCKET"),
		S3AccessKey: os.Getenv("PARKRR_S3_ACCESS_KEY"),
		S3SecretKey: os.Getenv("PARKRR_S3_SECRET_KEY"),
		S3Region:    os.Getenv("PARKRR_S3_REGION"),
		S3Prefix:    getenv("PARKRR_S3_PREFIX", "parkrr/"),
		S3UseSSL:    getenvBool("PARKRR_S3_USE_SSL", true),
	}

	cfg.TaxExportMaxReceiptBytes = DefaultTaxExportMaxReceiptBytes
	if value := strings.TrimSpace(os.Getenv("PARKRR_TAX_EXPORT_MAX_RECEIPT_MB")); value != "" {
		mb, err := strconv.ParseInt(value, 10, 64)
		if err != nil || mb < 1 || mb > 1024 {
			return nil, fmt.Errorf("PARKRR_TAX_EXPORT_MAX_RECEIPT_MB must be an integer from 1 to 1024")
		}
		cfg.TaxExportMaxReceiptBytes = mb << 20
	}

	// Allow assembling the DB URL from discrete parts (docker-compose friendly).
	if cfg.DatabaseURL == "" {
		host := getenv("PARKRR_DB_HOST", "db")
		port := getenv("PARKRR_DB_PORT", "5432")
		user := getenv("PARKRR_DB_USER", "parkrr")
		pass := getenv("PARKRR_DB_PASSWORD", "parkrr")
		name := getenv("PARKRR_DB_NAME", "parkrr")
		ssl := getenv("PARKRR_DB_SSLMODE", "disable")
		dbURL := url.URL{
			Scheme: "postgres", User: url.UserPassword(user, pass),
			Host: net.JoinHostPort(host, port), Path: "/" + name,
			RawQuery: url.Values{"sslmode": {ssl}}.Encode(),
		}
		cfg.DatabaseURL = dbURL.String()
		// Surface the silent defaults — fine on a private Docker network, a footgun
		// once the DB is exposed or on a separate host.
		if pass == "parkrr" {
			slog.Warn("config: using the default database password 'parkrr' — set PARKRR_DB_PASSWORD in production")
		}
		if ssl == "disable" {
			slog.Warn("config: database TLS is off (sslmode=disable) — set PARKRR_DB_SSLMODE for a remote/separate-host DB")
		}
	}

	cfg.MaintenanceDatabaseURL = cfg.DatabaseURL
	cfg.RequireRestrictedDBRole = getenvBool("PARKRR_REQUIRE_RESTRICTED_DB_ROLE", false)
	owner, ownerPassword := os.Getenv("PARKRR_DB_OWNER_USER"), os.Getenv("PARKRR_DB_OWNER_PASSWORD")
	if owner != "" || ownerPassword != "" || cfg.RequireRestrictedDBRole {
		dsn, err := url.Parse(cfg.DatabaseURL)
		if err != nil || (dsn.Scheme != "postgres" && dsn.Scheme != "postgresql") || dsn.User == nil {
			return nil, fmt.Errorf("separate database roles require PARKRR_DATABASE_URL to be a PostgreSQL connection URI with a request username")
		}
		if owner == "" || ownerPassword == "" || owner == dsn.User.Username() {
			return nil, fmt.Errorf("set PARKRR_DB_OWNER_USER and PARKRR_DB_OWNER_PASSWORD for a distinct maintenance role")
		}
		if password, ok := dsn.User.Password(); ok && password == ownerPassword {
			return nil, fmt.Errorf("request and maintenance roles require distinct passwords")
		}
		if dsn.Query().Has("user") || dsn.Query().Has("password") {
			return nil, fmt.Errorf("specify database credentials in the URI authority when using separate roles")
		}
		cfg.RequestDatabaseUser = dsn.User.Username()
		dsn.User = url.UserPassword(owner, ownerPassword)
		cfg.MaintenanceDatabaseURL = dsn.String()
	}

	// Die Geschäftszeitzone wird als time.Local gesetzt (in main), nicht durch dreißig
	// Signaturen gereicht: time.Local ist in Go die Prozesszone, und sie EINMAL zu
	// setzen macht jedes time.Now(), jedes t.Date() und jeden Kalendervergleich der
	// Anwendung auf einen Schlag einheitlich — statt die Zone an einer Stelle zu
	// vergessen (Hundert 13).
	//
	// Ein unbekannter Zonenname wird ABGEWIESEN statt still auf UTC zurückzufallen:
	// ein Tippfehler wie "Europe/Wien" würde sonst die Kalendergrenzen still um bis
	// zu zwei Stunden verschieben, und das fällt erst beim Jahresabschluss auf.
	cfg.Location = time.Local
	if tz := strings.TrimSpace(cfg.TimeZone); tz != "" {
		loc, lerr := time.LoadLocation(tz)
		if lerr != nil {
			return nil, fmt.Errorf("PARKRR_TIMEZONE %q is not a known IANA time zone: %w", tz, lerr)
		}
		cfg.Location = loc
	}

	if cfg.PasskeyOnly && strings.TrimSpace(cfg.WebAuthnRPID) == "" {
		return nil, fmt.Errorf("PARKRR_PASSKEY_ONLY=true requires PARKRR_WEBAUTHN_RP_ID: without WebAuthn there would be no way to log in at all")
	}

	if cfg.AdminPassword == "" {
		return nil, fmt.Errorf("PARKRR_ADMIN_PASSWORD must be set")
	}
	if cfg.SessionSecret == "" {
		return nil, fmt.Errorf("PARKRR_SESSION_SECRET must be set (use a long random string)")
	}
	if len(cfg.SessionSecret) < 32 {
		return nil, fmt.Errorf("PARKRR_SESSION_SECRET must be at least 32 bytes long; only the length is enforced, so supply a random value (e.g. `openssl rand -base64 48`) — its entropy is your responsibility")
	}
	// The backup key is optional (empty = backups disabled), but when set it must
	// be as strong as the session secret — it protects every database dump.
	if cfg.BackupKey != "" && len(cfg.BackupKey) < 32 {
		return nil, fmt.Errorf("PARKRR_BACKUP_KEY must be at least 32 bytes long when set (supply a random value, e.g. `openssl rand -base64 48`)")
	}
	// The metrics token guards a public route (/metrics on the app port) with a
	// bearer comparison only, so it needs the same floor as the other secrets.
	if cfg.MetricsToken != "" && len(cfg.MetricsToken) < 32 {
		return nil, fmt.Errorf("PARKRR_METRICS_TOKEN must be at least 32 bytes long when set (supply a random value, e.g. `openssl rand -base64 48`)")
	}
	// The examples are public values, not usable deployment credentials.
	for _, secret := range []struct{ name, value string }{
		{"PARKRR_ADMIN_PASSWORD", cfg.AdminPassword},
		{"PARKRR_SESSION_SECRET", cfg.SessionSecret},
		{"PARKRR_BACKUP_KEY", cfg.BackupKey},
		{"PARKRR_METRICS_TOKEN", cfg.MetricsToken},
	} {
		if isPlaceholderSecret(secret.value) {
			return nil, fmt.Errorf("%s contains a public placeholder; replace it with your own value", secret.name)
		}
	}
	// Reject an unknown SMTP TLS mode rather than silently degrading to cleartext:
	// only none|tls|starttls are handled by the mailer.
	switch strings.ToLower(cfg.SMTPTLS) {
	case "none", "tls", "starttls":
	default:
		return nil, fmt.Errorf("PARKRR_SMTP_TLS must be one of none|tls|starttls (got %q)", cfg.SMTPTLS)
	}

	return cfg, nil
}

func isPlaceholderSecret(value string) bool {
	value = strings.ToLower(value)
	return strings.Contains(value, "change-me") || strings.Contains(value, "changeme") || strings.Contains(value, "change_me")
}

func getenv(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func getenvInt(key string, def int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		// A malformed value silently falling back to the default can hide a typo in
		// an operational limit; surface it instead of swallowing it (finding MAINT-01).
		slog.Warn("invalid integer config value; using default", "key", key, "value", v, "default", def)
		return def
	}
	return n
}

// splitList parses a comma- or space-separated list, dropping empties.
func splitList(s string) []string {
	fields := strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' })
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if f = strings.TrimSpace(f); f != "" {
			out = append(out, f)
		}
	}
	return out
}

func getenvBool(key string, def bool) bool {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		// Especially dangerous for security switches: PARKRR_METRICS_REQUIRE_AUTH=treu
		// would silently become the default and disable an intended control. Warn
		// loudly rather than fall back in silence (finding MAINT-01).
		slog.Warn("invalid boolean config value; using default", "key", key, "value", v, "default", def)
		return def
	}
	return b
}
