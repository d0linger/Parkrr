package database

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// A browser restore runs the archive's SQL as the database owner. A tampered
// archive could therefore replace a guard function with a no-op, drop or disable
// an immutability trigger (invoices, payments, tax, audit_log), add a trigger of
// its own or a SECURITY DEFINER function. The guards are captured from the live
// database right before the restore and re-asserted afterwards, so the restored
// database ends up with exactly the triggers and trigger functions the running
// release had, whatever the archive contained.

// guardTrigger is one non-internal trigger in the public schema together with the
// definition of its trigger function.
type guardTrigger struct {
	Table      string `json:"table"` // schema-qualified, quoted (regclass text)
	Name       string `json:"name"`
	TriggerDef string `json:"trigger_def"`
	Enabled    string `json:"enabled"` // pg_trigger.tgenabled: O, D, R or A
	FuncDef    string `json:"func_def"`
}

// GuardSnapshot is the guard reference of the live database: its triggers in
// public, the definitions of all of Parkrr's own functions in public (the trigger
// functions and the helpers they call, such as parkrr_purge_allowed), and what the
// live database already had of the objects verifyGuards looks for (disabled
// triggers, SECURITY DEFINER functions, further schemas such as an operator's
// reporting schema or a provider's). Only what the restore ADDS to that baseline
// is refused. The zero value means "no reference" (a restore started by an older
// release is being recovered): ReassertGuards then only logs what it finds.
type GuardSnapshot struct {
	Triggers  []guardTrigger  `json:"triggers"`
	Functions []string        `json:"functions"`
	Baseline  map[string]bool `json:"baseline"`
	Captured  bool            `json:"captured"`
}

// Empty reports whether no trigger was captured.
func (g GuardSnapshot) Empty() bool { return len(g.Triggers) == 0 }

type guardQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

const guardTriggersSQL = `
SELECT c.oid::regclass::text, t.tgname, pg_get_triggerdef(t.oid), t.tgenabled::text,
       -- Only Parkrr's own functions are re-created; built-in trigger functions
       -- (pg_catalog) cannot be replaced by a restore anyway.
       CASE WHEN fn.nspname = 'public' THEN pg_get_functiondef(t.tgfoid) ELSE '' END
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  JOIN pg_namespace fn ON fn.oid = p.pronamespace
 WHERE NOT t.tgisinternal AND n.nspname = 'public'
 ORDER BY 1, 2`

// guardFunctionsSQL lists every plain function and procedure in public that no
// extension owns: the release's own SQL, which a restore must not alter.
const guardFunctionsSQL = `
SELECT pg_get_functiondef(p.oid)
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
   AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
 ORDER BY p.oid::regprocedure::text`

// CaptureGuards reads the guard reference of the live database. The live database
// must already carry the running release's schema (it is migrated first), so the
// reference is what this release defines. A failure is returned: a restore must
// not replace the database without a reference.
func CaptureGuards(ctx context.Context, q guardQuerier) (GuardSnapshot, error) {
	rows, err := q.Query(ctx, guardTriggersSQL)
	if err != nil {
		return GuardSnapshot{}, fmt.Errorf("read guard triggers: %w", err)
	}
	triggers, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (guardTrigger, error) {
		var g guardTrigger
		err := row.Scan(&g.Table, &g.Name, &g.TriggerDef, &g.Enabled, &g.FuncDef)
		return g, err
	})
	if err != nil {
		return GuardSnapshot{}, fmt.Errorf("read guard triggers: %w", err)
	}
	rows, err = q.Query(ctx, guardFunctionsSQL)
	if err != nil {
		return GuardSnapshot{}, fmt.Errorf("read guard functions: %w", err)
	}
	functions, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return GuardSnapshot{}, fmt.Errorf("read guard functions: %w", err)
	}
	present, err := guardFindings(ctx, q)
	if err != nil {
		return GuardSnapshot{}, err
	}
	baseline := make(map[string]bool, len(present))
	for _, p := range present {
		baseline[p] = true
	}
	return GuardSnapshot{Triggers: triggers, Functions: functions, Baseline: baseline, Captured: true}, nil
}

// ReassertGuards runs after a restore and its migrations, as the database owner.
// With a snapshot it re-creates every captured trigger function and trigger with
// its captured enable state and drops triggers the snapshot does not know. It then
// refuses (returns an error) when the restore left a disabled trigger in public, a
// SECURITY DEFINER function outside the extensions, or a schema the live database
// did not have before. Without a snapshot these findings are only logged, so the
// recovery of an interrupted restore is never blocked by them.
func ReassertGuards(ctx context.Context, pool *pgxpool.Pool, snap GuardSnapshot) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if !snap.Empty() {
			if err := reassertFromSnapshot(ctx, tx, snap); err != nil {
				return err
			}
		}
		return verifyGuards(ctx, tx, snap)
	})
}

func reassertFromSnapshot(ctx context.Context, tx pgx.Tx, snap GuardSnapshot) error {
	known := make(map[string]bool, len(snap.Triggers))
	for _, g := range snap.Triggers {
		known[g.Table+"\x00"+g.Name] = true
	}
	// Drop triggers the archive added.
	rows, err := tx.Query(ctx, `
		SELECT c.oid::regclass::text, t.tgname
		  FROM pg_trigger t
		  JOIN pg_class c ON c.oid = t.tgrelid
		  JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE NOT t.tgisinternal AND n.nspname = 'public'`)
	if err != nil {
		return fmt.Errorf("list restored triggers: %w", err)
	}
	type tableTrigger struct{ table, name string }
	var extra []tableTrigger
	for rows.Next() {
		var tt tableTrigger
		if err := rows.Scan(&tt.table, &tt.name); err != nil {
			rows.Close()
			return fmt.Errorf("list restored triggers: %w", err)
		}
		if !known[tt.table+"\x00"+tt.name] {
			extra = append(extra, tt)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("list restored triggers: %w", err)
	}
	for _, tt := range extra {
		slog.Warn("restore: dropping a trigger the running release does not define", "table", tt.table, "trigger", tt.name)
		if _, err := tx.Exec(ctx, "DROP TRIGGER IF EXISTS "+pgx.Identifier{tt.name}.Sanitize()+" ON "+tt.table); err != nil {
			return fmt.Errorf("drop foreign trigger %s on %s: %w", tt.name, tt.table, err)
		}
	}
	// Re-create the release's functions (helpers first, then the trigger
	// functions), then the triggers with their enable state.
	seen := make(map[string]bool)
	for _, def := range snap.Functions {
		if seen[def] {
			continue
		}
		seen[def] = true
		if _, err := tx.Exec(ctx, def); err != nil {
			return fmt.Errorf("re-create guard function: %w", err)
		}
	}
	for _, g := range snap.Triggers {
		if g.FuncDef == "" || seen[g.FuncDef] {
			continue
		}
		seen[g.FuncDef] = true
		if _, err := tx.Exec(ctx, g.FuncDef); err != nil {
			return fmt.Errorf("re-create guard function for %s: %w", g.Name, err)
		}
	}
	for _, g := range snap.Triggers {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, g.Table).Scan(&exists); err != nil {
			return fmt.Errorf("check table %s: %w", g.Table, err)
		}
		if !exists {
			slog.Warn("restore: guarded table missing after restore", "table", g.Table, "trigger", g.Name)
			continue
		}
		if _, err := tx.Exec(ctx, "DROP TRIGGER IF EXISTS "+pgx.Identifier{g.Name}.Sanitize()+" ON "+g.Table); err != nil {
			return fmt.Errorf("drop trigger %s: %w", g.Name, err)
		}
		if _, err := tx.Exec(ctx, g.TriggerDef); err != nil {
			return fmt.Errorf("re-create trigger %s: %w", g.Name, err)
		}
		if mode := enableClause(g.Enabled); mode != "" {
			if _, err := tx.Exec(ctx, "ALTER TABLE "+g.Table+" "+mode+" TRIGGER "+pgx.Identifier{g.Name}.Sanitize()); err != nil {
				return fmt.Errorf("set trigger state %s: %w", g.Name, err)
			}
		}
	}
	return nil
}

// enableClause maps tgenabled to the ALTER TABLE clause that restores it. A newly
// created trigger is 'O' (enabled), which needs no clause.
func enableClause(state string) string {
	switch state {
	case "D":
		return "DISABLE"
	case "A":
		return "ENABLE ALWAYS"
	case "R":
		return "ENABLE REPLICA"
	}
	return ""
}

// verifyGuards refuses what the restore added to the captured baseline.
func verifyGuards(ctx context.Context, tx pgx.Tx, snap GuardSnapshot) error {
	found, err := guardFindings(ctx, tx)
	if err != nil {
		return err
	}
	var problems []string
	for _, f := range found {
		if !snap.Baseline[f] {
			problems = append(problems, f)
		}
	}
	if len(problems) == 0 {
		return nil
	}
	if !snap.Captured {
		for _, p := range problems {
			slog.Warn("restore: guard check without reference snapshot", "finding", p)
		}
		return nil
	}
	return errors.New("restored database failed the guard check: " + strings.Join(problems, "; "))
}

// guardFindings lists disabled triggers in public, SECURITY DEFINER functions
// outside the extensions and schemas other than public, parkrr_control, the
// system schemas and the extensions' schemas, each as "<kind>: <object>".
func guardFindings(ctx context.Context, q guardQuerier) ([]string, error) {
	var out []string
	collect := func(label, sql string) error {
		rows, err := q.Query(ctx, sql)
		if err != nil {
			return fmt.Errorf("verify restored guards (%s): %w", label, err)
		}
		defer rows.Close()
		for rows.Next() {
			var s string
			if err := rows.Scan(&s); err != nil {
				return fmt.Errorf("verify restored guards (%s): %w", label, err)
			}
			out = append(out, label+": "+s)
		}
		return rows.Err()
	}
	if err := collect("disabled trigger", `
		SELECT c.oid::regclass::text || '.' || t.tgname
		  FROM pg_trigger t
		  JOIN pg_class c ON c.oid = t.tgrelid
		  JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'public' AND t.tgenabled = 'D'`); err != nil {
		return nil, err
	}
	if err := collect("security definer function", `
		SELECT p.oid::regprocedure::text
		  FROM pg_proc p
		  JOIN pg_namespace n ON n.oid = p.pronamespace
		 WHERE p.prosecdef
		   AND n.nspname NOT IN ('pg_catalog', 'information_schema')
		   AND n.nspname NOT LIKE 'pg\_%'
		   AND NOT EXISTS (SELECT 1 FROM pg_depend d
		                    WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`); err != nil {
		return nil, err
	}
	if err := collect("unexpected schema", `
		SELECT n.nspname
		  FROM pg_namespace n
		 WHERE n.nspname NOT IN ('public', 'parkrr_control', 'information_schema')
		   AND n.nspname NOT LIKE 'pg\_%'
		   AND n.oid NOT IN (SELECT extnamespace FROM pg_extension)`); err != nil {
		return nil, err
	}
	return out, nil
}
