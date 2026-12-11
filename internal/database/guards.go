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
	table      string // schema-qualified, quoted (regclass text)
	name       string
	triggerDef string
	enabled    string // pg_trigger.tgenabled: O, D, R or A
	funcDef    string
}

// GuardSnapshot is the set of guard triggers of the live database, plus what the
// live database already had of the objects verifyGuards looks for (disabled
// triggers, SECURITY DEFINER functions, further schemas such as an operator's
// reporting schema or a provider's). Only what the restore ADDS to that baseline is
// refused. The zero value means "unknown" (an interrupted restore is being
// recovered): ReassertGuards then only logs what it finds.
type GuardSnapshot struct {
	triggers []guardTrigger
	baseline map[string]bool
	captured bool
}

// Empty reports whether nothing was captured.
func (g GuardSnapshot) Empty() bool { return len(g.triggers) == 0 }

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

// CaptureGuards reads the guard triggers of the live database. A failure returns
// the zero snapshot (verification without a reference) and is logged.
func CaptureGuards(ctx context.Context, q guardQuerier) GuardSnapshot {
	rows, err := q.Query(ctx, guardTriggersSQL)
	if err != nil {
		slog.Warn("restore: current guard triggers unreadable; only verifying afterwards", "err", err)
		return GuardSnapshot{}
	}
	defer rows.Close()
	var out []guardTrigger
	for rows.Next() {
		var g guardTrigger
		if err := rows.Scan(&g.table, &g.name, &g.triggerDef, &g.enabled, &g.funcDef); err != nil {
			slog.Warn("restore: current guard triggers unreadable; only verifying afterwards", "err", err)
			return GuardSnapshot{}
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		slog.Warn("restore: current guard triggers unreadable; only verifying afterwards", "err", err)
		return GuardSnapshot{}
	}
	rows.Close()
	present, err := guardFindings(ctx, q)
	if err != nil {
		slog.Warn("restore: current guard baseline unreadable; only verifying afterwards", "err", err)
		return GuardSnapshot{triggers: out}
	}
	baseline := make(map[string]bool, len(present))
	for _, p := range present {
		baseline[p] = true
	}
	return GuardSnapshot{triggers: out, baseline: baseline, captured: true}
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
	known := make(map[string]bool, len(snap.triggers))
	for _, g := range snap.triggers {
		known[g.table+"\x00"+g.name] = true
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
	// Re-create the trigger functions, then the triggers with their enable state.
	seen := make(map[string]bool)
	for _, g := range snap.triggers {
		if g.funcDef == "" || seen[g.funcDef] {
			continue
		}
		seen[g.funcDef] = true
		if _, err := tx.Exec(ctx, g.funcDef); err != nil {
			return fmt.Errorf("re-create guard function for %s: %w", g.name, err)
		}
	}
	for _, g := range snap.triggers {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, g.table).Scan(&exists); err != nil {
			return fmt.Errorf("check table %s: %w", g.table, err)
		}
		if !exists {
			slog.Warn("restore: guarded table missing after restore", "table", g.table, "trigger", g.name)
			continue
		}
		if _, err := tx.Exec(ctx, "DROP TRIGGER IF EXISTS "+pgx.Identifier{g.name}.Sanitize()+" ON "+g.table); err != nil {
			return fmt.Errorf("drop trigger %s: %w", g.name, err)
		}
		if _, err := tx.Exec(ctx, g.triggerDef); err != nil {
			return fmt.Errorf("re-create trigger %s: %w", g.name, err)
		}
		if mode := enableClause(g.enabled); mode != "" {
			if _, err := tx.Exec(ctx, "ALTER TABLE "+g.table+" "+mode+" TRIGGER "+pgx.Identifier{g.name}.Sanitize()); err != nil {
				return fmt.Errorf("set trigger state %s: %w", g.name, err)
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
		if !snap.baseline[f] {
			problems = append(problems, f)
		}
	}
	if len(problems) == 0 {
		return nil
	}
	if !snap.captured {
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
