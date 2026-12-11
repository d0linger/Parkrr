package database

import (
	"context"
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
	snap := CaptureGuards(ctx, pool)
	if snap.Empty() {
		t.Fatal("no guard triggers captured from a migrated database")
	}
	found := false
	for _, g := range snap.triggers {
		found = found || g.name == "trg_guard_invoices"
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
	snap := CaptureGuards(ctx, pool)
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
			if _, err := tx.Exec(ctx, "ALTER TABLE "+table+" OWNER TO "+role); err != nil {
				t.Fatal(err)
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
