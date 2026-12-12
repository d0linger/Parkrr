// Package database manages the Postgres connection pool and schema migrations.
package database

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// shortSum abbreviates a checksum for error messages without ever slicing past the
// end — a stored value is not guaranteed to be a full-length hash.
func shortSum(s string) string {
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

// migrationChecksum hasht eine Migration ZEILENENDEN-UNABHÄNGIG.
//
// Die Prüfsumme lief zuerst über die rohen Bytes. Damit hing der Start der
// Anwendung daran, mit welchen Zeilenenden die .sql-Dateien gerade im
// Arbeitsverzeichnis lagen — und die lagen gemischt vor (057 mit CRLF zwischen
// lauter LF-Nachbarn, viele alte ebenfalls CRLF), während .gitattributes für
// *.sql keine Regel hatte. Ein Checkout mit core.autocrlf=true, ein Editor, der
// eine Datei anders speichert, oder ein späteres `git add --renormalize` hätten
// bei JEDER bereits eingespielten Installation einen Startabbruch erzeugt, dessen
// eigener Rat ("add a NEW migration instead") nicht hilft: die aufgezeichnete
// Prüfsumme lässt sich nur noch von Hand in der Datenbank korrigieren.
//
// Normalisiert wird nur, was kein Inhalt ist: CRLF und ein einzelnes CR werden zu
// LF. Eine echte inhaltliche Änderung fällt weiter auf — genau dafür gibt es die
// Prüfsumme. Zusätzlich pinnt .gitattributes *.sql jetzt mit `-text`.
func migrationChecksum(b []byte) string {
	return sha256Hex(normalizeEOL(b))
}

func sha256Hex(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func normalizeEOL(b []byte) []byte {
	const cr, lf = "\r", "\n"
	norm := bytes.ReplaceAll(b, []byte(cr+lf), []byte(lf))
	return bytes.ReplaceAll(norm, []byte(cr), []byte(lf))
}

// legacyChecksumMatch meldet, ob stored eine VOR der Normalisierung aufgezeichnete
// Prüfsumme derselben Datei ist — dieselbe Migration, nur anders gezählt.
//
// Geprüft werden beide Richtungen, denn die alte Prüfsumme lief über die Bytes, wie
// sie beim DAMALIGEN Auschecken auf der Platte lagen: entweder wie jetzt eingebettet
// (LF-Arbeitskopie) oder mit CRLF (Auschecken mit core.autocrlf=true). Nur die erste
// zu kennen half genau der Installation nicht, um derentwillen es die Ausnahme gibt:
// eine, die CRLF aufgezeichnet hat und jetzt LF eingebettet bekommt — sie lief in den
// Startabbruch, dessen eigener Rat („add a NEW migration instead") nicht hilft, weil
// sich der aufgezeichnete Wert nur noch von Hand in der Datenbank korrigieren lässt.
func legacyChecksumMatch(b []byte, stored string) bool {
	if stored == sha256Hex(b) {
		return true
	}
	// Erst hier normalisieren: der Zweig darüber trifft die häufigere Herkunft
	// (Prüfsumme über die Bytes, wie sie eingebettet sind) und braucht die Kopie nicht.
	crlf := bytes.ReplaceAll(normalizeEOL(b), []byte("\n"), []byte("\r\n"))
	return stored == sha256Hex(crlf)
}

//go:embed migrations/*.sql
var migrationFS embed.FS

// Connect opens a pgx connection pool and waits until the database is reachable.
func Connect(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}
	// Default to 10, but honor an explicit pool_max_conns in the DSN (ParseConfig
	// already parsed it) — lets the test suite cap each package's pool so parallel
	// `go test ./...` doesn't collectively overwhelm a small test-DB container.
	// Production leaves it unset and keeps 10.
	if !strings.Contains(url, "pool_max_conns") {
		cfg.MaxConns = 10
	}
	cfg.MinConns = 1
	cfg.MaxConnLifetime = time.Hour
	// Server-side backstop: no single statement may run unbounded and pin a
	// pooled connection, even if a handler forgets a context deadline.
	if cfg.ConnConfig.RuntimeParams == nil {
		cfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	cfg.ConnConfig.RuntimeParams["statement_timeout"] = "10000" // ms
	// Die Sitzungszeitzone an die Geschäftszeitzone des Prozesses binden (Hundert 13).
	// Ohne das rechnet die Anwendung Kalendergrenzen in time.Local, während `now()`,
	// `CURRENT_DATE` und jeder Cast in der Datenbank in DEREN Zone rechnen. Läuft der
	// Container in UTC und der Betrieb in Wien, liegt zwischen 00:00 und 02:00 ein
	// Fenster, in dem beide Seiten einen anderen Tag meinen — und genau dort entstehen
	// Zahlungen mit dem Datum von gestern.
	//
	// NUR bei einem echten IANA-Namen. Ohne gesetztes TZ/PARKRR_TIMEZONE heißt
	// time.Local schlicht "Local" — das ist kein Zonenname, den Postgres kennt, und
	// der Verbindungsaufbau scheitert dann mit
	//   FATAL: invalid value for parameter "TimeZone": "Local"
	// also mit einer Anwendung, die gar nicht mehr startet. In dem Fall bleibt die
	// Datenbank bei ihrer eigenen Vorgabe: unverändertes Verhalten.
	if tz := time.Local.String(); tz != "" && tz != "Local" {
		cfg.ConnConfig.RuntimeParams["TimeZone"] = tz
	}

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("create pool: %w", err)
	}

	// Retry until Postgres accepts connections (container startup ordering).
	deadline := time.Now().Add(60 * time.Second)
	for {
		pingCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = pool.Ping(pingCtx)
		cancel()
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			pool.Close()
			return nil, fmt.Errorf("database not reachable: %w", err)
		}
		// Cancellation-aware backoff: a shutdown during connect retry returns at once
		// instead of blocking the full second per iteration (finding L-03).
		select {
		case <-ctx.Done():
			pool.Close()
			return nil, ctx.Err()
		case <-time.After(1 * time.Second):
		}
	}

	return pool, nil
}

// CheckRequestRole catches legacy cluster credentials before they reach a handler.
func CheckRequestRole(ctx context.Context, pool *pgxpool.Pool) error {
	return checkRequestRole(ctx, pool)
}

func checkRequestRole(ctx context.Context, q interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}) error {
	var privileged bool
	err := q.QueryRow(ctx, `SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
		OR r.rolbypassrls OR pg_has_role(r.oid, d.datdba, 'MEMBER')
		OR has_schema_privilege(r.oid, 'public', 'CREATE')
		-- An owner of a single table or function can disable its triggers, TRUNCATE
		-- it or replace the guard function, whatever the schema privileges say.
		OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		            WHERE n.nspname IN ('public', 'parkrr_control')
		              AND pg_has_role(r.oid, c.relowner, 'MEMBER'))
		OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		            WHERE n.nspname IN ('public', 'parkrr_control')
		              AND pg_has_role(r.oid, p.proowner, 'MEMBER'))
		FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
		WHERE r.rolname = current_user`).Scan(&privileged)
	if err != nil {
		return fmt.Errorf("check request database role: %w", err)
	}
	if privileged {
		return errors.New("request database role has administrative, schema or table ownership privileges; complete the database role upgrade in docs/operations.md")
	}
	return nil
}

// migrationLockKey is a fixed advisory-lock key ("prkr") that serializes schema
// migrations across application instances, so two pods starting at once cannot
// apply the same migration concurrently.
const migrationLockKey int64 = 0x70726b72

// MigrateForRequests keeps the authoritative migration ledger read-only for a
// separate request role, including after a logical restore recreates the table.
func MigrateForRequests(ctx context.Context, owner *pgxpool.Pool, requestRole string) error {
	if err := Migrate(ctx, owner); err != nil {
		return err
	}
	// pg_restore --no-privileges recreates functions with default PUBLIC
	// execute access. Reapply both table and function ACLs on every startup.
	return pgx.BeginFunc(ctx, owner, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "REVOKE EXECUTE ON FUNCTION public.parkrr_prune_audit_batch(timestamptz, boolean) FROM PUBLIC"); err != nil {
			return fmt.Errorf("protect audit retention function: %w", err)
		}
		if requestRole == "" {
			return nil
		}
		role := pgx.Identifier{requestRole}.Sanitize()
		// The erasure ledger (migration 095) is written by every anonymisation and
		// deletion. Grant it explicitly: an external database provisioned without
		// default privileges would otherwise make each erasure fail.
		for _, sql := range []string{
			"GRANT USAGE ON SCHEMA parkrr_control TO ",
			"GRANT SELECT, INSERT ON parkrr_control.erasures TO ",
		} {
			if _, err := tx.Exec(ctx, sql+role); err != nil {
				return fmt.Errorf("grant erasure ledger: %w", err)
			}
		}
		for _, sql := range []string{
			// The request role only appends to the ledger: wiping it would let a
			// later restore bring erased people back.
			"REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER ON parkrr_control.erasures FROM ",
			// The restore reference holds SQL the owner executes after a restore.
			// Only the owner may touch it.
			"REVOKE ALL ON parkrr_control.restore_repairs FROM ",
			"REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON public.schema_migrations FROM ",
			"REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER ON public.audit_log FROM ",
			"REVOKE EXECUTE ON FUNCTION public.parkrr_prune_audit_batch(timestamptz, boolean) FROM ",
		} {
			if _, err := tx.Exec(ctx, sql+role); err != nil {
				return fmt.Errorf("protect maintenance privileges: %w", err)
			}
		}
		var unsafe bool
		if err := tx.QueryRow(ctx, `SELECT has_table_privilege($1, 'public.audit_log', 'UPDATE, DELETE, TRUNCATE, TRIGGER')
			OR has_function_privilege($1, 'public.parkrr_prune_audit_batch(timestamptz,boolean)', 'EXECUTE')`, requestRole).Scan(&unsafe); err != nil {
			return fmt.Errorf("check audit privileges: %w", err)
		}
		if unsafe {
			return errors.New("request role inherits audit maintenance privileges; remove the inherited grant")
		}
		// Effective privileges, inherited ones and PUBLIC included: a direct REVOKE
		// does not remove a grant the role receives through a group.
		if err := tx.QueryRow(ctx, `SELECT has_table_privilege($1, 'parkrr_control.erasures', 'UPDATE, DELETE, TRUNCATE, TRIGGER')
			OR has_table_privilege($1, 'parkrr_control.restore_repairs', 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')`, requestRole).Scan(&unsafe); err != nil {
			return fmt.Errorf("check control privileges: %w", err)
		}
		if unsafe {
			return errors.New("request role can change parkrr_control.erasures or parkrr_control.restore_repairs through an inherited grant; remove that grant")
		}
		return nil
	})
}

// Migrate applies all embedded SQL migrations that have not yet run. It holds a
// Postgres advisory lock for the duration so only one instance migrates at a
// time; others block until it finishes, then find every migration applied.
func Migrate(ctx context.Context, pool *pgxpool.Pool) (retErr error) {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire migration connection: %w", err)
	}
	defer conn.Release()

	// The pool sets a 10s statement_timeout as a per-request backstop, but that
	// must not apply to migrations (a large DDL/backfill can legitimately run
	// longer) or to the advisory-lock wait (which blocks until a peer finishes
	// migrating). Lift it for this connection and restore it before release so the
	// pooled connection returns to the default.
	if _, err := conn.Exec(ctx, `SET statement_timeout = 0`); err != nil {
		return fmt.Errorf("relax statement timeout for migrations: %w", err)
	}
	defer func() {
		resetCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(resetCtx, `SET statement_timeout = 10000`); err != nil {
			// Couldn't restore the cap: close the underlying connection so the pool
			// discards it on Release rather than handing out an unbounded one.
			_ = conn.Conn().Close(resetCtx)
		}
	}()

	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, migrationLockKey); err != nil {
		return fmt.Errorf("acquire migration lock: %w", err)
	}
	defer func() {
		// Release on a fresh context so a cancelled ctx still unlocks.
		unlockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var unlocked bool
		unlockErr := conn.QueryRow(unlockCtx,
			`SELECT pg_advisory_unlock($1)`, migrationLockKey).Scan(&unlocked)
		if unlockErr == nil && unlocked {
			return
		}
		// Never return a session that may still own the global migration lock to
		// the pool. Surface the unlock failure and evict the physical connection.
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer closeCancel()
		_ = conn.Conn().Close(closeCtx)
		if unlockErr == nil {
			unlockErr = errors.New("advisory lock was not owned by migration connection")
		}
		unlockErr = fmt.Errorf("release migration advisory lock %d: %w", migrationLockKey, unlockErr)
		if retErr == nil {
			retErr = unlockErr
		} else {
			retErr = errors.Join(retErr, unlockErr)
		}
	}()

	_, err = conn.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version TEXT PRIMARY KEY,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`)
	if err != nil {
		return fmt.Errorf("create migrations table: %w", err)
	}
	// Checksum column added later; existing rows keep NULL and are simply not
	// verifiable (we never saw their original content). Applying it here rather than
	// as a numbered migration avoids a chicken-and-egg problem: the runner needs the
	// column before it processes the first file.
	if _, err = conn.Exec(ctx,
		`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`); err != nil {
		return fmt.Errorf("add migrations checksum column: %w", err)
	}

	entries, err := migrationFS.ReadDir("migrations")
	if err != nil {
		return fmt.Errorf("read migrations dir: %w", err)
	}

	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)

	for _, name := range names {
		sqlBytes, err := migrationFS.ReadFile("migrations/" + name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		sum := migrationChecksum(sqlBytes)

		// Versions were keyed by FILENAME only, so editing an already-applied migration
		// silently never re-ran and two installations could drift apart unnoticed
		// (finding API-34). The checksum makes that drift a loud startup failure.
		var applied bool
		var stored *string
		if err := conn.QueryRow(ctx,
			`SELECT true, checksum FROM schema_migrations WHERE version = $1`, name,
		).Scan(&applied, &stored); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("check migration %s: %w", name, err)
		}
		if applied {
			switch {
			case stored == nil:
				// Applied before checksums existed: adopt it, we cannot verify the past.
				if _, err := conn.Exec(ctx,
					`UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL`,
					name, sum); err != nil {
					return fmt.Errorf("backfill checksum for %s: %w", name, err)
				}
			case *stored == sum:
				// Der Normalfall: bereits normalisiert aufgezeichnet, nichts zu tun.
				// Dieser Zweig MUSS vor dem folgenden stehen. Für jede Datei ohne CR
				// sind rohe und normalisierte Summe identisch — der Aufhebe-Zweig traf
				// dann bei JEDEM Start auf ALLE diese Migrationen zu und schrieb den
				// Wert zurück, der ohnehin schon dort stand: Dutzende überflüssige
				// UPDATE je Prozessstart, unter der Migrations-Sperre, und ein Start
				// gegen eine nur lesbare Kopie schlug daran fehl.
			case legacyChecksumMatch(sqlBytes, *stored):
				// Vor der Normalisierung gespeicherte Prüfsumme über die ROHEN Bytes:
				// inhaltlich dieselbe Datei, nur anders gezählt. Auf den normalisierten
				// Wert heben, damit ein späterer Zeilenenden-Wechsel sie nicht bricht.
				if _, err := conn.Exec(ctx,
					`UPDATE schema_migrations SET checksum = $2 WHERE version = $1`,
					name, sum); err != nil {
					return fmt.Errorf("upgrade checksum for %s: %w", name, err)
				}
			default:
				return fmt.Errorf("migration %s was modified after it was applied "+
					"(recorded %s, now %s): an applied migration must never be edited — "+
					"add a NEW migration instead", name, shortSum(*stored), shortSum(sum))
			}
			continue
		}

		err = pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
			if name == "031_concurrency_guards.sql" {
				if err := preflightSettlementUniqueness(ctx, tx); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
				return err
			}
			_, err := tx.Exec(ctx,
				`INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`, name, sum)
			return err
		})
		if err != nil {
			return fmt.Errorf("apply migration %s: %w", name, err)
		}
	}

	return ensureControlSchema(ctx, conn)
}

// preflightSettlementUniqueness stops legacy upgrades before migration 031 can
// delete duplicate allocation evidence. Never rewrite an applied migration.
func preflightSettlementUniqueness(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, `LOCK TABLE payment_allocations, invoice_source IN SHARE ROW EXCLUSIVE MODE`); err != nil {
		return fmt.Errorf("lock legacy settlement evidence: %w", err)
	}
	var allocations, sources int
	if err := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM (SELECT 1 FROM payment_allocations GROUP BY kind, ref_id HAVING count(*) > 1) a),
		(SELECT count(*) FROM (SELECT 1 FROM invoice_source GROUP BY kind, ref_id, period_key HAVING count(*) > 1) s)`).Scan(&allocations, &sources); err != nil {
		return fmt.Errorf("inspect legacy settlement evidence: %w", err)
	}
	if allocations > 0 || sources > 0 {
		return fmt.Errorf("legacy settlement conflicts: %d allocation groups, %d invoice-source groups; upgrade stopped without deleting evidence; export conflicting IDs, back up and resolve explicitly before retrying", allocations, sources)
	}
	return nil
}

// auditPruneBatch caps how many rows a single DELETE statement removes.
//
// The size matters because audit_log carries a FOR EACH ROW plpgsql trigger
// (migration 008) and every pooled connection runs under statement_timeout=10s.
// One unbounded DELETE therefore has a hard cliff, and past it the failure mode is
// not "slow" but "never": the statement is cancelled, the whole transaction rolls
// back, and exactly zero rows are removed — so the next run faces the same backlog
// and fails identically, forever.
//
// Measured against the real schema and trigger on this deployment's Postgres:
// 200k rows delete in 515 ms (~390k rows/s), while 4M rows hit the 10s cap and
// removed nothing at all, twice in a row. 20k rows is ~50 ms, two orders of
// magnitude inside the cap, and keeps each transaction (and so each lock hold on
// an append-only table) short.
const auditPruneBatch = 20000

// PruneAuditLog applies the retention policy. Each batch runs in its own
// maintenance transaction through the database retention policy (migration 094).
//
// keep is the long window (records of who changed what). shortKeep, when > 0 and
// shorter than keep, additionally ages out approved short-lived actions. Pass 0 to
// disable the short tier so everything follows keep. Returns the total pruned.
//
// Per-batch commits are deliberate: retention is idempotent, so partial progress is
// durable and a cancelled run resumes where it stopped instead of discarding its
// work. The returned count is therefore meaningful even alongside an error.
func PruneAuditLog(ctx context.Context, pool *pgxpool.Pool, keep, shortKeep time.Duration) (int64, error) {
	var total int64
	// keep <= 0 means "keep the trail forever" — skip the long pass entirely; the
	// short tier below is an independent setting and still applies.
	if keep > 0 {
		n, err := pruneAuditBatched(ctx, pool, time.Now().Add(-keep), false)
		total += n
		if err != nil {
			return total, err
		}
	}
	// Short tier: auth/ops noise only, and only when it actually shortens the
	// window (a shortKeep >= keep would be a no-op the long pass already covered).
	//
	// The short tier filters by action. That list protects
	// records of account by ENTITY, but a short-lived ACTION is noise whatever it
	// references: a payment reminder is logged under entity 'invoice' because it
	// concerns that invoice, yet the mail is not the record — the invoice is. With
	// the entity filter the highest-volume noise category on a reminder-sending
	// deployment was the one category the tier provably could not touch.
	// Migration 094 enforces the action allowlist with a documented reason per entry
	// pinned in the retention tests.
	if shortKeep > 0 && (keep <= 0 || shortKeep < keep) {
		n, err := pruneAuditBatched(ctx, pool, time.Now().Add(-shortKeep), true)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// pruneAuditBatched runs one retention pass to completion in bounded batches. The
// cutoff is computed once by the caller so the set being deleted cannot grow while
// the loop drains it, which is what guarantees termination.
func pruneAuditBatched(ctx context.Context, pool *pgxpool.Pool, cutoff time.Time, shortTier bool) (int64, error) {
	var total int64
	for {
		// Stop cleanly on a cancelled/expired context rather than letting the next
		// BeginFunc fail: everything committed so far is kept.
		if err := ctx.Err(); err != nil {
			return total, err
		}
		var n int64
		err := pool.QueryRow(ctx, `SELECT public.parkrr_prune_audit_batch($1, $2)`, cutoff, shortTier).Scan(&n)
		if err != nil {
			return total, err
		}
		total += n
		// A short batch means the matching set is drained.
		if n < auditPruneBatch {
			return total, nil
		}
	}
}
