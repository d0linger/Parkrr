package server

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/database"
)

// WICHTIG: die Testpersonen heissen NICHT 'Integration'. Das Paket internal/handlers
// raeumt in seinem Teardown `DELETE FROM persons WHERE last_name = 'Integration'` ab,
// und `go test ./...` laesst beide Pakete GLEICHZEITIG auf dieselbe Datenbank los —
// die Person verschwand dann zwischen INSERT und Token-Anlage (FK-Verletzung).
func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv("PARKRR_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("PARKRR_TEST_DATABASE_URL not set; skipping expiry-cleanup integration test")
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
	t.Cleanup(pool.Close)
	return pool
}

// Die Nebentabellen wurden bisher nur BEILÄUFIG aufgeräumt: beim Anlegen des
// nächsten Portal-Links, beim Start der nächsten Passkey-Zeremonie. Wer das nicht
// mehr tut, räumt auch nicht mehr auf — die abgelaufenen Zeilen bleiben für immer
// liegen (Hundert 32). Der Test belegt, dass der Sweep genau das Abgelaufene
// entfernt und das Gültige stehen lässt.
func TestExpirySweepsRemoveOnlyExpiredRows(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	var personID int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO persons (first_name, last_name) VALUES ('Sweep','ServerSweep') RETURNING id`).Scan(&personID); err != nil {
		t.Fatalf("insert person: %v", err)
	}
	t.Cleanup(func() {
		c := context.Background()
		_, _ = pool.Exec(c, `DELETE FROM self_service_tokens WHERE person_id=$1`, personID)
		_, _ = pool.Exec(c, `DELETE FROM persons WHERE id=$1`, personID)
	})

	// Ein frischer und ein lange abgelaufener Portal-Link.
	var liveTok, deadTok int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO self_service_tokens (token_hash, person_id, expires_at)
		 VALUES ('sweep-live', $1, now() + interval '10 days') RETURNING id`, personID).Scan(&liveTok); err != nil {
		t.Fatalf("insert live token: %v", err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO self_service_tokens (token_hash, person_id, expires_at)
		 VALUES ('sweep-dead', $1, now() - interval '90 days') RETURNING id`, personID).Scan(&deadTok); err != nil {
		t.Fatalf("insert expired token: %v", err)
	}
	// Eine abgelaufene Passkey-Zeremonie.
	if _, err := pool.Exec(ctx,
		`INSERT INTO webauthn_ceremonies (id, data, expires_at)
		 VALUES ('sweep-ceremony', '{}', now() - interval '1 hour')
		 ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`); err != nil {
		t.Fatalf("insert ceremony: %v", err)
	}

	for _, s := range expirySweeps {
		if _, err := pool.Exec(ctx, s.sql); err != nil {
			t.Fatalf("sweep %s: %v", s.table, err)
		}
	}

	var liveLeft, deadLeft, ceremonyLeft int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM self_service_tokens WHERE id=$1`, liveTok).Scan(&liveLeft); err != nil {
		t.Fatalf("count live: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM self_service_tokens WHERE id=$1`, deadTok).Scan(&deadLeft); err != nil {
		t.Fatalf("count dead: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM webauthn_ceremonies WHERE id='sweep-ceremony'`).Scan(&ceremonyLeft); err != nil {
		t.Fatalf("count ceremony: %v", err)
	}
	if liveLeft != 1 {
		t.Error("der GÜLTIGE Portal-Link wurde mitentfernt")
	}
	if deadLeft != 0 {
		t.Error("der lange abgelaufene Portal-Link blieb liegen")
	}
	if ceremonyLeft != 0 {
		t.Error("die abgelaufene Passkey-Zeremonie blieb liegen")
	}
}

// Ein gerade erst abgelaufener Link soll in der Verwaltung noch als "abgelaufen"
// sichtbar bleiben, statt spurlos zu verschwinden — deshalb die 30 Tage Nachlauf.
func TestExpirySweepKeepsRecentlyExpiredPortalLinks(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	var personID int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO persons (first_name, last_name) VALUES ('Nachlauf','ServerSweep') RETURNING id`).Scan(&personID); err != nil {
		t.Fatalf("insert person: %v", err)
	}
	t.Cleanup(func() {
		c := context.Background()
		_, _ = pool.Exec(c, `DELETE FROM self_service_tokens WHERE person_id=$1`, personID)
		_, _ = pool.Exec(c, `DELETE FROM persons WHERE id=$1`, personID)
	})
	var tok int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO self_service_tokens (token_hash, person_id, expires_at)
		 VALUES ('sweep-recent', $1, now() - interval '2 days') RETURNING id`, personID).Scan(&tok); err != nil {
		t.Fatalf("insert token: %v", err)
	}
	for _, s := range expirySweeps {
		if _, err := pool.Exec(ctx, s.sql); err != nil {
			t.Fatalf("sweep %s: %v", s.table, err)
		}
	}
	var left int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM self_service_tokens WHERE id=$1`, tok).Scan(&left); err != nil {
		t.Fatalf("count: %v", err)
	}
	if left != 1 {
		t.Error("ein erst vor zwei Tagen abgelaufener Link wurde bereits entfernt — der Nachlauf fehlt")
	}
}

// Der Lauf selbst, nicht seine Teile: was ihm fehlt, bliebe sonst unbemerkt liegen. Jede
// Tabelle, die er aufräumt, hat hier eine abgelaufene Zeile.
func TestExpiryCleanupRunsEverySweep(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()
	id := func(sql string, args ...any) (n int64) {
		t.Helper()
		if err := pool.QueryRow(ctx, sql, args...).Scan(&n); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return n
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	person := id(`INSERT INTO persons (first_name, last_name) VALUES ('Lauf','ServerSweep') RETURNING id`)
	garage := id(`INSERT INTO garages (name) VALUES ('ServerSweep ' || gen_random_uuid()) RETURNING id`)
	user := id(`INSERT INTO users (username, password_hash, role) VALUES ('serversweep-' || gen_random_uuid(), 'x', 'editor') RETURNING id`)
	t.Cleanup(func() {
		c := context.Background()
		_, _ = pool.Exec(c, `DELETE FROM garages WHERE id=$1`, garage)
		_, _ = pool.Exec(c, `DELETE FROM self_service_tokens WHERE person_id=$1`, person)
		_, _ = pool.Exec(c, `DELETE FROM persons WHERE id=$1`, person)
		_, _ = pool.Exec(c, `DELETE FROM users WHERE id=$1`, user)
	})
	hall := id(`INSERT INTO halls (garage_id, name) VALUES ($1, 'Lauf') RETURNING id`, garage)
	exec(`INSERT INTO hall_spot_batches (hall_id, op, versions, placed, created_at) VALUES ($1, '1-' || repeat('a', 32), '{}', '[]', now() - interval '100 days')`, hall)
	exec(`INSERT INTO self_service_tokens (token_hash, person_id, expires_at) VALUES ('lauf-' || $1::bigint, $1, now() - interval '90 days')`, person)
	exec(`INSERT INTO webauthn_ceremonies (id, data, expires_at) VALUES ('lauf-' || $1::bigint, '{}', now() - interval '1 hour')`, person)
	exec(`INSERT INTO sessions (token, user_id, expires_at) VALUES ('lauf-' || $1::bigint, $1, now() - interval '1 hour')`, user)
	waiting := id(`INSERT INTO waitlist (name, created_at) VALUES ('Lauf ServerSweep', now() - interval '13 months') RETURNING id`)

	mgr, err := auth.NewManager(pool, auth.SessionConfig{MaxAge: 3600}, false, false, "a-sufficiently-long-test-secret")
	if err != nil {
		t.Fatal(err)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); StartExpiryCleanup(pool, mgr, stop) }()
	defer func() { close(stop); <-done }()

	left := map[string]int64{}
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		left = map[string]int64{
			"hall_spot_batches":   id(`SELECT count(*) FROM hall_spot_batches WHERE hall_id=$1`, hall),
			"self_service_tokens": id(`SELECT count(*) FROM self_service_tokens WHERE person_id=$1`, person),
			"webauthn_ceremonies": id(`SELECT count(*) FROM webauthn_ceremonies WHERE id='lauf-' || $1::bigint`, person),
			"sessions":            id(`SELECT count(*) FROM sessions WHERE user_id=$1`, user),
			"waitlist":            id(`SELECT count(*) FROM waitlist WHERE id=$1`, waiting),
		}
		if left["hall_spot_batches"]+left["self_service_tokens"]+left["webauthn_ceremonies"]+left["sessions"]+left["waitlist"] == 0 {
			return
		}
	}
	t.Errorf("nach dem Lauf noch da: %v", left)
}
