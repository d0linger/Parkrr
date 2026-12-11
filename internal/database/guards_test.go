package database

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func functionDef(t *testing.T, ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, name string) string {
	t.Helper()
	var def string
	if err := q.QueryRow(ctx, `SELECT pg_get_functiondef(($1)::regproc)`, name).Scan(&def); err != nil {
		t.Fatal(err)
	}
	return def
}

// A tampered archive may replace a guard function with a no-op, disable a guard
// trigger and add a trigger of its own. ReassertGuards must put back exactly what
// the running release had.
func TestReassertGuardsRestoresTamperedTriggers(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	snap, err := CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	if snap.Empty() {
		t.Fatal("no guard triggers captured from a migrated database")
	}
	found := false
	for _, g := range snap.Triggers {
		found = found || g.Name == "trg_guard_invoices"
	}
	if !found {
		t.Fatal("trg_guard_invoices missing from the snapshot")
	}
	want := functionDef(t, ctx, pool, "public.parkrr_guard_invoices")
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS zz_guard_probe ON persons`)
		if err := ReassertGuards(context.Background(), pool, snap); err != nil {
			t.Errorf("cleanup reassert: %v", err)
		}
	})
	for _, sql := range []string{
		`CREATE OR REPLACE FUNCTION public.parkrr_guard_invoices() RETURNS trigger
		   LANGUAGE plpgsql AS $$ BEGIN RETURN COALESCE(NEW, OLD); END $$`,
		`ALTER TABLE invoices DISABLE TRIGGER trg_guard_invoices`,
		`CREATE TRIGGER zz_guard_probe BEFORE UPDATE ON persons
		   FOR EACH ROW EXECUTE FUNCTION public.parkrr_guard_invoices()`,
	} {
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatalf("tamper %q: %v", sql, err)
		}
	}
	if err := ReassertGuards(ctx, pool, snap); err != nil {
		t.Fatalf("reassert: %v", err)
	}
	if got := functionDef(t, ctx, pool, "public.parkrr_guard_invoices"); got != want {
		t.Fatalf("guard function not restored:\n%s", got)
	}
	var enabled string
	if err := pool.QueryRow(ctx, `SELECT tgenabled::text FROM pg_trigger
		WHERE tgname='trg_guard_invoices' AND tgrelid='public.invoices'::regclass`).Scan(&enabled); err != nil {
		t.Fatal(err)
	}
	if enabled != "O" {
		t.Fatalf("guard trigger state %q after reassert, want O", enabled)
	}
	var extra int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_trigger WHERE tgname='zz_guard_probe'`).Scan(&extra); err != nil {
		t.Fatal(err)
	}
	if extra != 0 {
		t.Fatal("trigger added by the archive survived")
	}
}

// Objects the live database already had (an operator's reporting schema) stay
// accepted; what the restore adds is refused. Without a reference snapshot (an
// interrupted restore) nothing is refused, so recovery is never blocked.
func TestReassertGuardsRefusesOnlyAddedObjects(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	suffix := fmt.Sprint(time.Now().UnixNano())
	operator := "zz_operator_" + suffix
	if _, err := pool.Exec(ctx, "CREATE SCHEMA "+operator); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+operator) })
	snap, err := CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	if err := ReassertGuards(ctx, pool, snap); err != nil {
		t.Fatalf("clean database with an operator schema refused: %v", err)
	}
	cases := []struct{ create, drop, want string }{
		{`CREATE FUNCTION public.zz_secdef_` + suffix + `() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
			`DROP FUNCTION IF EXISTS public.zz_secdef_` + suffix + `()`, "security definer"},
		{`CREATE SCHEMA zz_schema_` + suffix, `DROP SCHEMA IF EXISTS zz_schema_` + suffix, "unexpected schema"},
	}
	for _, c := range cases {
		if _, err := pool.Exec(ctx, c.create); err != nil {
			t.Fatalf("%s: %v", c.create, err)
		}
		err := ReassertGuards(ctx, pool, snap)
		noRef := ReassertGuards(ctx, pool, GuardSnapshot{})
		if _, derr := pool.Exec(context.Background(), c.drop); derr != nil {
			t.Errorf("%s: %v", c.drop, derr)
		}
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: got %v, want an error mentioning %q", c.create, err, c.want)
		}
		if noRef != nil {
			t.Errorf("%s: recovery without a snapshot blocked: %v", c.create, noRef)
		}
	}
}

// A request role that owns a single table can disable its triggers or TRUNCATE
// it, so the restricted-role check must refuse it.
func TestCheckRequestRoleRefusesTableOwnership(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	var canCreateRole bool
	var serverVersion int
	if err := pool.QueryRow(ctx, "SELECT rolsuper OR rolcreaterole, current_setting('server_version_num')::integer FROM pg_roles WHERE rolname=current_user").Scan(&canCreateRole, &serverVersion); err != nil {
		t.Fatal(err)
	}
	if !canCreateRole {
		t.Skip("ownership fixture requires CREATEROLE")
	}
	roleName := fmt.Sprintf("parkrr_owner_probe_%d", time.Now().UnixNano())
	role := pgx.Identifier{roleName}.Sanitize()
	if _, err := pool.Exec(ctx, "CREATE ROLE "+role); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup := context.Background()
		_, _ = pool.Exec(cleanup, "DROP OWNED BY "+role)
		_, _ = pool.Exec(cleanup, "DROP ROLE "+role)
	})
	membership := "GRANT " + role + " TO CURRENT_USER"
	if serverVersion >= 160000 {
		membership += " WITH SET TRUE, INHERIT TRUE"
	}
	if _, err := pool.Exec(ctx, membership); err != nil {
		t.Fatal(err)
	}
	check := func(own bool) error {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		if own {
			table := pgx.Identifier{"public", "zz_owned_" + roleName}.Sanitize()
			if _, err := tx.Exec(ctx, "CREATE TABLE "+table+" (id int)"); err != nil {
				t.Fatal(err)
			}
			// A non-superuser may only hand a table to a role that can create in
			// its schema: grant CREATE for the transfer, take it back afterwards,
			// so ownership stays the only reason for the refusal.
			for _, sql := range []string{
				"GRANT CREATE ON SCHEMA public TO " + role,
				"ALTER TABLE " + table + " OWNER TO " + role,
				"REVOKE CREATE ON SCHEMA public FROM " + role,
			} {
				if _, err := tx.Exec(ctx, sql); err != nil {
					t.Fatal(err)
				}
			}
		}
		if _, err := tx.Exec(ctx, "SET LOCAL ROLE "+role); err != nil {
			t.Fatal(err)
		}
		return checkRequestRole(ctx, tx)
	}
	if err := check(false); err != nil {
		t.Skipf("fixture role is privileged in this cluster already: %v", err)
	}
	if err := check(true); err == nil {
		t.Fatal("request role owning a table passed the restricted-role check")
	}
}

// The reference covers the helpers the guard functions call, not only the trigger
// functions: an archive that replaces parkrr_purge_allowed() with "true" must not
// survive the restore.
func TestReassertGuardsRestoresHelperFunctions(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	snap, err := CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	// The reference travels through parkrr_control as JSON.
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	var stored GuardSnapshot
	if err := json.Unmarshal(raw, &stored); err != nil {
		t.Fatal(err)
	}
	want := functionDef(t, ctx, pool, "public.parkrr_purge_allowed")
	t.Cleanup(func() {
		if err := ReassertGuards(context.Background(), pool, snap); err != nil {
			t.Errorf("cleanup reassert: %v", err)
		}
	})
	if _, err := pool.Exec(ctx, `CREATE OR REPLACE FUNCTION public.parkrr_purge_allowed() RETURNS boolean
		LANGUAGE sql AS 'SELECT true'`); err != nil {
		t.Fatal(err)
	}
	if err := ReassertGuards(ctx, pool, stored); err != nil {
		t.Fatalf("reassert: %v", err)
	}
	if got := functionDef(t, ctx, pool, "public.parkrr_purge_allowed"); got != want {
		t.Fatalf("helper function not restored:\n%s", got)
	}
}

// The repair row is the durable link between a restore and its repair: the mark
// that the replacement committed is set only by the restore transaction.
func TestRestoreRepairMarker(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	snap, err := CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("cli-test-%d", time.Now().UnixNano())
	t.Cleanup(func() { _ = FinishRestoreRepair(context.Background(), pool, id) })
	if err := BeginRestoreRepair(ctx, pool, id, snap); err != nil {
		t.Fatal(err)
	}
	rep, ok, err := LoadRestoreRepair(ctx, pool, id)
	if err != nil || !ok || rep.Committed || len(rep.Guards.Triggers) != len(snap.Triggers) || !rep.Guards.Captured {
		t.Fatalf("fresh marker: ok=%v committed=%v triggers=%d err=%v", ok, rep.Committed, len(rep.Guards.Triggers), err)
	}
	// A rolled-back restore leaves it uncommitted.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, RestoreCommitStatement(id)); err != nil {
		t.Fatal(err)
	}
	_ = tx.Rollback(ctx)
	if rep, _, _ := LoadRestoreRepair(ctx, pool, id); rep.Committed {
		t.Fatal("rolled-back restore marked committed")
	}
	if _, err := pool.Exec(ctx, RestoreCommitStatement(id)); err != nil {
		t.Fatal(err)
	}
	pending, err := PendingRestoreRepairs(ctx, pool, "cli-test-")
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, p := range pending {
		found = found || (p.ID == id && p.Committed)
	}
	if !found {
		t.Fatal("committed marker not listed")
	}
	if err := FinishRestoreRepair(ctx, pool, id); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := LoadRestoreRepair(ctx, pool, id); ok {
		t.Fatal("marker survived FinishRestoreRepair")
	}
	if !strings.Contains(RestoreCommitStatement("a'b"), "'a''b'") {
		t.Fatal("marker id not quoted")
	}
}

// The control tables exist even when schema_migrations claims 095 ran (a restored
// archive carries that row, but not parkrr_control), and persons anonymised
// before the ledger existed are recorded.
func TestControlSchemaIndependentOfMigrationMarkers(t *testing.T) {
	pool := testPool(t)
	ctx := t.Context()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	var pid int64
	if err := pool.QueryRow(ctx, `INSERT INTO persons (first_name, last_name, anonymized)
		VALUES ('Anonymisiert', '#x', true) RETURNING id`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM persons WHERE id=$1`, pid)
		_, _ = pool.Exec(context.Background(), `DELETE FROM parkrr_control.erasures WHERE person_id=$1`, pid)
	})
	if _, err := pool.Exec(ctx, `DROP TABLE parkrr_control.erasures`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	var recorded bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM parkrr_control.erasures WHERE person_id=$1)`, pid).Scan(&recorded); err != nil {
		t.Fatalf("ledger not provisioned again: %v", err)
	}
	if !recorded {
		t.Fatal("an earlier anonymisation is missing from the ledger")
	}
}
