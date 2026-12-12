package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/database"
	"github.com/preining/parkrr/internal/handlers"
)

// restoreRepairLockName names the advisory lock that serializes the startup
// repair of an interrupted CLI restore across replicas.
const restoreRepairLockName = "parkrr.cli-restore-repair"

// finishCLIRestore establishes every postcondition of a committed CLI restore and
// then removes its repair row. pool is the maintenance (owner) pool.
func finishCLIRestore(ctx context.Context, pool *pgxpool.Pool, requestUser string,
	rep database.RestoreRepair, live handlers.LiveLinks, out io.Writer) error {
	if err := database.MigrateForRequests(ctx, pool, requestUser); err != nil {
		return fmt.Errorf("schema migration failed: %w", err)
	}
	if err := database.ReassertGuards(ctx, pool, rep.Guards); err != nil {
		return fmt.Errorf("the guard check failed: %w", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM sessions`); err != nil {
		return fmt.Errorf("could not purge sessions: %w", err)
	}
	post := handlers.New(pool)
	if err := post.ReapplyLiveLinks(ctx, live); err != nil {
		return fmt.Errorf("could not revoke outdated portal links: %w", err)
	}
	replay, err := post.ReapplyErasures(ctx)
	if err != nil {
		return fmt.Errorf("could not re-apply erasures: %w", err)
	}
	if replay.Persons > 0 {
		_, _ = fmt.Fprintf(out, "re-applied %d erasure(s) made after the backup.\n", replay.Persons)
	}
	if replay.ReviewSignatures+replay.ReviewAttachments > 0 {
		_, _ = fmt.Fprintf(out, "review the historical owner of %d signature(s) and %d attachment(s) of re-erased persons.\n",
			replay.ReviewSignatures, replay.ReviewAttachments)
	}
	if rep.Committed {
		n, err := post.HoldRestoredMail(ctx)
		if err != nil {
			return fmt.Errorf("could not hold restored mail: %w", err)
		}
		if n > 0 {
			_, _ = fmt.Fprintf(out, "held %d restored queued mail(s) for review (mail queue: retry to send).\n", n)
		}
	}
	return database.FinishRestoreRepair(ctx, pool, rep.ID)
}

// resumeCLIRestoreRepairs runs at startup, before the application serves. A CLI
// restore that stopped after its replacement committed left a committed repair
// row: its postconditions are established now (portal links fail closed: all
// restored links are revoked). A row whose replacement never committed is
// removed, and the live data stays as it is.
//
// Replicas start under a shared lease, so two of them can get here together. The
// repair runs under one database-wide lock, and the markers are read again once
// it is held: a replica that waited skips what the other one already finished
// (a second pass would sign out new sessions and hold newly queued mail).
func resumeCLIRestoreRepairs(ctx context.Context, pool *pgxpool.Pool, requestUser string) error {
	pending, err := database.PendingRestoreRepairs(ctx, pool, "cli-")
	if err != nil || len(pending) == 0 {
		return err
	}
	// The lock lives on its own connection, outside the pool: the repair below
	// needs the pool's connections, and a small pool would otherwise wait on
	// itself.
	conn, err := pgx.ConnectConfig(ctx, pool.Config().ConnConfig)
	if err != nil {
		return fmt.Errorf("restore repair lock: %w", err)
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1, 0))`, restoreRepairLockName); err != nil {
		return fmt.Errorf("restore repair lock: %w", err)
	}
	defer func() {
		_, _ = conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock(hashtextextended($1, 0))`, restoreRepairLockName)
	}()
	pending, err = database.PendingRestoreRepairs(ctx, pool, "cli-")
	if err != nil {
		return err
	}
	for _, rep := range pending {
		if !rep.Committed {
			slog.Warn("a CLI restore did not replace the database; removing its marker", "restore", rep.ID)
			if err := database.FinishRestoreRepair(ctx, pool, rep.ID); err != nil {
				return err
			}
			continue
		}
		slog.Warn("finishing an interrupted CLI restore before serving", "restore", rep.ID)
		if err := finishCLIRestore(ctx, pool, requestUser, rep, handlers.LiveLinks{}, io.Discard); err != nil {
			return fmt.Errorf("interrupted CLI restore %s: %w", rep.ID, err)
		}
	}
	return nil
}
