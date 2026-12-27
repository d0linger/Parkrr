package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/preining/parkrr/internal/backup"
	"github.com/preining/parkrr/internal/config"
	"github.com/preining/parkrr/internal/database"
	"github.com/preining/parkrr/internal/handlers"
)

// parseRestoreArgs takes one file and --force. Anything else is a typing error, and a guess
// would overwrite the database with the wrong archive.
func parseRestoreArgs(args []string) (file string, force, ok bool) {
	for _, a := range args {
		switch {
		case a == "--force":
			force = true
		case a == "" || strings.HasPrefix(a, "-") || file != "":
			return "", false, false
		default:
			file = a
		}
	}
	return file, force, file != ""
}

// runRestore implements "parkrr restore <file.dump.enc> [--force]": decrypt and
// pg_restore a backup into the configured database. DESTRUCTIVE — requires a
// typed confirmation unless --force (for non-interactive ops).
func runRestore(args []string) int {
	file, force, ok := parseRestoreArgs(args)
	if !ok {
		fmt.Fprintln(os.Stderr, "usage: parkrr restore <file.dump.enc> [--force]")
		return 2
	}
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintln(os.Stderr, "config:", err)
		return 1
	}
	if cfg.BackupKey == "" {
		fmt.Fprintln(os.Stderr, "PARKRR_BACKUP_KEY is not set — cannot decrypt the backup")
		return 1
	}
	// The decrypted dump is as large as the database: keep it on the backup volume,
	// not in a possibly tiny /tmp. The offline CLI is also the documented route for
	// large legacy (v1/v2) archives, which the server refuses to buffer.
	backup.ConfigureWorkDir(cfg.BackupDir)
	backup.SetLegacyArchiveLimit(1 << 30)
	// Open once before confirmation so a missing/unreadable operator path fails
	// early. RestoreFile re-opens it after the exclusive safety lease is held.
	// #nosec G304 G703 -- this is an operator-supplied CLI restore path.
	f, err := os.Open(file)
	if err != nil {
		fmt.Fprintln(os.Stderr, "read backup:", err)
		return 1
	}
	_ = f.Close()
	if !force {
		fmt.Printf("This will OVERWRITE the database with %q.\nType RESTORE to confirm: ", file)
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if strings.TrimSpace(line) != "RESTORE" {
			fmt.Println("aborted.")
			return 1
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	lease, err := database.TryAcquireRestoreLease(ctx, cfg.MaintenanceDatabaseURL)
	if errors.Is(err, database.ErrApplicationActive) {
		fmt.Fprintln(os.Stderr, "restore refused: stop every running Parkrr application instance first")
		return 1
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "restore safety check failed:", err)
		return 1
	}
	defer func() { _ = lease.Release() }()
	pool, err := database.Connect(ctx, cfg.MaintenanceDatabaseURL)
	if err != nil {
		fmt.Fprintln(os.Stderr, "could not connect to the database:", err)
		return 1
	}
	defer pool.Close()
	// The guard reference is what THIS release defines: bring the current
	// database to its schema first. A database too broken to migrate cannot serve
	// as the reference; restore into an empty database instead.
	if err := database.Migrate(ctx, pool); err != nil {
		fmt.Fprintln(os.Stderr, "restore refused: the current database could not be brought to this release's schema, "+
			"which the restore needs as its reference (restore into an empty database instead):", err)
		return 1
	}
	// Links revoked after the snapshot must stay revoked (see handlers.LiveLinks).
	// The pruning runs inside the restore transaction: if anything later fails or
	// the process dies, the committed restore already carries it, and a retry that
	// finds the restore uncommitted captures the original state again.
	live := handlers.CaptureLiveLinks(ctx, pool)
	guards, err := database.CaptureGuards(ctx, pool)
	if err != nil {
		fmt.Fprintln(os.Stderr, "restore refused: could not record the guard reference:", err)
		return 1
	}
	// The reference and the mark that the replacement committed live in
	// parkrr_control. If this process stops after the commit, the next start of
	// the application finishes the repair before it serves (resumeCLIRestoreRepairs).
	repairID := "cli-" + time.Now().UTC().Format("20060102T150405.000000000Z")
	if err := database.BeginRestoreRepair(ctx, pool, repairID, guards); err != nil {
		fmt.Fprintln(os.Stderr, "restore refused:", err)
		return 1
	}
	// The repair after the commit has time of its own: the restore may use up all of ctx.
	repairCtx, cancelRepair := context.WithTimeout(context.WithoutCancel(ctx), time.Hour)
	defer cancelRepair()
	if err := backup.RestoreFileThen(ctx, cfg.MaintenanceDatabaseURL, file, cfg.BackupKey,
		live.RestoreEpilogue()+"\n"+database.RestoreCommitStatement(repairID)); err != nil {
		fmt.Fprintln(os.Stderr, "restore failed:", err)
		// The error can arrive after PostgreSQL committed (psql exits after the
		// COMMIT). The marker stays: if the replacement committed, the repair runs
		// now; otherwise the next start of Parkrr removes the marker.
		rep, ok, lerr := database.LoadRestoreRepair(repairCtx, pool, repairID)
		if lerr != nil {
			fmt.Fprintln(os.Stderr, "could not read the restore marker:", lerr)
			fmt.Fprintln(os.Stderr, "whether the database was replaced is unknown; the next start of Parkrr checks the marker and repairs or clears it.")
			return 1
		}
		if !ok || !rep.Committed {
			fmt.Fprintln(os.Stderr, "the database was not replaced; the next start of Parkrr clears the restore marker.")
			return 1
		}
		fmt.Fprintln(os.Stderr, "the database was replaced nevertheless; finishing the repair.")
		pool.Reset()
		if err := finishCLIRestore(repairCtx, pool, cfg.RequestDatabaseUser, rep, live, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "restored, but", err, "- the next start of Parkrr repeats the repair.")
		}
		return 1
	}
	// pg_restore recreated every table; drop connections holding cached plans.
	pool.Reset()
	rep, _, err := database.LoadRestoreRepair(repairCtx, pool, repairID)
	if err != nil {
		fmt.Fprintln(os.Stderr, "restored, but the restore reference is unreadable:", err)
		return 1
	}
	if err := finishCLIRestore(repairCtx, pool, cfg.RequestDatabaseUser, rep, live, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "restored, but", err)
		return 1
	}
	fmt.Println("restore complete.")
	return 0
}
