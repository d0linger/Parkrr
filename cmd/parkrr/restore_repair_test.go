package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/database"
	"github.com/preining/parkrr/internal/handlers"
	"github.com/preining/parkrr/internal/restorectl"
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

// Whichever way a database was restored: nobody stays signed in, and what a plan loaded
// before it still sends is refused. The epoch of every hall is above any such plan's.
func TestRestoreEndsSessionsAndEarlierPlans(t *testing.T) {
	pool := bootstrapTestPool(t)
	ctx := t.Context()
	snap, err := database.CaptureGuards(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	tag := time.Now().UnixNano()
	var garage, hall, user int64
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM garages WHERE id=$1`, garage)
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id=$1`, user)
	})
	for _, q := range []struct {
		to  *int64
		sql string
		arg any
	}{
		{&garage, `INSERT INTO garages (name) VALUES ($1) RETURNING id`, fmt.Sprintf("Restore-%d", tag)},
		{&hall, `INSERT INTO halls (garage_id, name) VALUES ($1, 'Halle') RETURNING id`, &garage},
		{&user, `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $1 || '@example.invalid', 'x', 'reader') RETURNING id`, fmt.Sprintf("restore-%d", tag)},
	} {
		if err := pool.QueryRow(ctx, q.sql, q.arg).Scan(q.to); err != nil {
			t.Fatal(err)
		}
	}
	for name, restored := range map[string]func(id string) error{
		"command line": func(id string) error {
			return finishCLIRestore(ctx, pool, "", database.RestoreRepair{ID: id, Committed: true, Guards: snap}, handlers.LiveLinks{}, io.Discard)
		},
		"browser": func(string) error {
			restores, err := restorectl.New(ctx, pool, true)
			if err != nil {
				return err
			}
			defer restores.Close()
			job, err := restores.Submit(ctx, restorectl.SubmitRequest{SourcePath: "none", SourceName: "none", Key: "none", ChecksumSHA256: strings.Repeat("0", 64)})
			if err != nil {
				return err
			}
			defer func() {
				restores.ForgetLocal(job.ID)
				_, _ = pool.Exec(context.Background(), `DELETE FROM parkrr_control.restore_jobs WHERE id=$1`, job.ID)
			}()
			return repairRestoredDatabase(ctx, pool, restores, job, handlers.LiveLinks{})
		},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := pool.Exec(ctx, `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`, fmt.Sprintf("%s-%d", name, tag), user); err != nil {
				t.Fatal(err)
			}
			var before, after, sessions int64
			if err := pool.QueryRow(ctx, `SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint`).Scan(&before); err != nil {
				t.Fatal(err)
			}
			if err := restored(fmt.Sprintf("cli-ends-%d", tag)); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT batch_epoch, (SELECT count(*) FROM sessions WHERE user_id=$2) FROM halls WHERE id=$1`, hall, user).Scan(&after, &sessions); err != nil {
				t.Fatal(err)
			}
			if after <= before || sessions != 0 {
				t.Errorf("epoch %d, want more than %d; %d sessions left", after, before, sessions)
			}
		})
	}
}
