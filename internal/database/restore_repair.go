package database

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// controlQuerier is what ensureControlSchema needs: a pooled connection or a tx.
type controlQuerier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// ensureControlSchema provisions the parkrr_control tables that must exist
// whatever schema_migrations says. Backups exclude parkrr_control but carry
// public.schema_migrations: restoring an archive that already lists migration 095
// onto a database that never ran it would otherwise leave the erasure ledger
// missing. It writes nothing when everything is in place, so a start against a
// read-only copy keeps working.
//
// It also records persons anonymised before the ledger existed (or whose ledger
// row is missing for another reason), so a later restore re-applies their
// erasure too.
func ensureControlSchema(ctx context.Context, q controlQuerier) error {
	var erasures, repairs bool
	if err := q.QueryRow(ctx, `SELECT to_regclass('parkrr_control.erasures') IS NOT NULL,
		to_regclass('parkrr_control.restore_repairs') IS NOT NULL`).Scan(&erasures, &repairs); err != nil {
		return fmt.Errorf("inspect control schema: %w", err)
	}
	if !erasures || !repairs {
		if _, err := q.Exec(ctx, `
			CREATE SCHEMA IF NOT EXISTS parkrr_control;
			CREATE TABLE IF NOT EXISTS parkrr_control.erasures (
			    person_id BIGINT PRIMARY KEY,
			    erased_at TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			-- One row per restore in progress: the guard reference captured before
			-- the database is replaced, and whether the replacement committed
			-- (set inside the restore transaction itself).
			CREATE TABLE IF NOT EXISTS parkrr_control.restore_repairs (
			    id         TEXT PRIMARY KEY,
			    guards     JSONB NOT NULL,
			    committed  BOOLEAN NOT NULL DEFAULT false,
			    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
			)`); err != nil {
			return fmt.Errorf("provision control schema: %w", err)
		}
	}
	var missing bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM persons p WHERE p.anonymized
		AND NOT EXISTS (SELECT 1 FROM parkrr_control.erasures e WHERE e.person_id = p.id))`).Scan(&missing); err != nil {
		return fmt.Errorf("inspect erasure ledger: %w", err)
	}
	if missing {
		if _, err := q.Exec(ctx, `INSERT INTO parkrr_control.erasures (person_id)
			SELECT id FROM persons WHERE anonymized ON CONFLICT (person_id) DO NOTHING`); err != nil {
			return fmt.Errorf("record earlier erasures: %w", err)
		}
	}
	return nil
}

// RestoreRepair is the durable state of one restore: the guard reference taken
// before the replacement and whether the replacement committed.
type RestoreRepair struct {
	ID        string
	Guards    GuardSnapshot
	Committed bool
}

// BeginRestoreRepair records the guard reference of a restore before the database
// is replaced. RestoreCommitStatement marks it committed inside the restore
// transaction, so the mark commits or rolls back with the replacement.
func BeginRestoreRepair(ctx context.Context, pool *pgxpool.Pool, id string, guards GuardSnapshot) error {
	raw, err := json.Marshal(guards)
	if err != nil {
		return fmt.Errorf("encode guard reference: %w", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO parkrr_control.restore_repairs (id, guards) VALUES ($1, $2)
		ON CONFLICT (id) DO UPDATE SET guards = EXCLUDED.guards, committed = false, created_at = now()`,
		id, raw); err != nil {
		return fmt.Errorf("record restore reference: %w", err)
	}
	return nil
}

// RestoreCommitStatement is the SQL that marks the repair row committed; it is
// appended to the restore transaction before its COMMIT.
func RestoreCommitStatement(id string) string {
	return "UPDATE parkrr_control.restore_repairs SET committed = true WHERE id = '" +
		strings.ReplaceAll(id, "'", "''") + "';"
}

// LoadRestoreRepair reads a repair row. ok is false when there is none (a restore
// started by an older release).
func LoadRestoreRepair(ctx context.Context, pool *pgxpool.Pool, id string) (rep RestoreRepair, ok bool, err error) {
	var raw []byte
	err = pool.QueryRow(ctx, `SELECT guards, committed FROM parkrr_control.restore_repairs WHERE id = $1`, id).
		Scan(&raw, &rep.Committed)
	if errors.Is(err, pgx.ErrNoRows) {
		return RestoreRepair{}, false, nil
	}
	if err != nil {
		return RestoreRepair{}, false, fmt.Errorf("read restore reference: %w", err)
	}
	if err := json.Unmarshal(raw, &rep.Guards); err != nil {
		return RestoreRepair{}, false, fmt.Errorf("decode restore reference: %w", err)
	}
	rep.ID = id
	return rep, true, nil
}

// PendingRestoreRepairs lists repair rows whose id starts with prefix.
func PendingRestoreRepairs(ctx context.Context, pool *pgxpool.Pool, prefix string) ([]RestoreRepair, error) {
	rows, err := pool.Query(ctx, `SELECT id FROM parkrr_control.restore_repairs
		WHERE starts_with(id, $1) ORDER BY created_at`, prefix)
	if err != nil {
		return nil, fmt.Errorf("list pending restore repairs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("list pending restore repairs: %w", err)
	}
	out := make([]RestoreRepair, 0, len(ids))
	for _, id := range ids {
		rep, ok, err := LoadRestoreRepair(ctx, pool, id)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, rep)
		}
	}
	return out, nil
}

// FinishRestoreRepair removes the repair row once every postcondition holds.
func FinishRestoreRepair(ctx context.Context, pool *pgxpool.Pool, id string) error {
	if _, err := pool.Exec(ctx, `DELETE FROM parkrr_control.restore_repairs WHERE id = $1`, id); err != nil {
		return fmt.Errorf("close restore reference: %w", err)
	}
	return nil
}
