package main

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/database"
)

// A CLI restore that stopped after its replacement committed is finished by the
// next start before the application serves; one that never committed leaves the
// live data (and its queued mail) alone.
func TestResumeCLIRestoreRepairs(t *testing.T) {
	pool := bootstrapTestPool(t)
	ctx := context.Background()
	snap, err := database.CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	queueMail := func() int64 {
		var id int64
		if err := pool.QueryRow(ctx, `INSERT INTO mail_outbox (kind, recipient, subject, body)
			VALUES ('invoice', 'resume-probe@example.com', 'S', 'B') RETURNING id`).Scan(&id); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DELETE FROM mail_outbox WHERE id=$1`, id) })
		return id
	}
	status := func(id int64) string {
		var s string
		if err := pool.QueryRow(ctx, `SELECT status FROM mail_outbox WHERE id=$1`, id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	marker := func(committed bool) string {
		id := fmt.Sprintf("cli-resume-%d", time.Now().UnixNano())
		t.Cleanup(func() { _ = database.FinishRestoreRepair(context.Background(), pool, id) })
		if err := database.BeginRestoreRepair(ctx, pool, id, snap); err != nil {
			t.Fatal(err)
		}
		if committed {
			if _, err := pool.Exec(ctx, database.RestoreCommitStatement(id)); err != nil {
				t.Fatal(err)
			}
		}
		return id
	}

	live := queueMail()
	uncommitted := marker(false)
	if err := resumeCLIRestoreRepairs(ctx, pool, ""); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := database.LoadRestoreRepair(ctx, pool, uncommitted); ok {
		t.Fatal("uncommitted marker left behind")
	}
	if status(live) != "queued" {
		t.Fatal("mail of a database that was never replaced was held")
	}

	committed := marker(true)
	if err := resumeCLIRestoreRepairs(ctx, pool, ""); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := database.LoadRestoreRepair(ctx, pool, committed); ok {
		t.Fatal("committed marker not closed after repair")
	}
	if status(live) != "failed" {
		t.Fatal("restored queued mail not held after an interrupted CLI restore")
	}
}

// The repair lock does not hold one of the pool's connections: a one-connection
// pool still completes the repair instead of waiting on itself.
func TestResumeCLIRestoreRepairsWithSingleConnectionPool(t *testing.T) {
	bootstrapTestPool(t) // migrates; skips without a test database
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	url := os.Getenv("PARKRR_TEST_DATABASE_URL")
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	id := fmt.Sprintf("cli-single-%d", time.Now().UnixNano())
	t.Cleanup(func() { _ = database.FinishRestoreRepair(context.Background(), pool, id) })
	if err := database.BeginRestoreRepair(ctx, pool, id, database.GuardSnapshot{}); err != nil {
		t.Fatal(err)
	}
	if err := resumeCLIRestoreRepairs(ctx, pool, ""); err != nil {
		t.Fatalf("resume with a one-connection pool: %v", err)
	}
	if _, ok, _ := database.LoadRestoreRepair(ctx, pool, id); ok {
		t.Fatal("uncommitted marker left behind")
	}
}
