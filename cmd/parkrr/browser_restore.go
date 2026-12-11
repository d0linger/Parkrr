package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/backup"
	"github.com/preining/parkrr/internal/database"
	"github.com/preining/parkrr/internal/handlers"
	"github.com/preining/parkrr/internal/restorectl"
)

const browserRestoreExecutionTimeout = 2 * time.Hour

// coordinateRestore either performs the locally-owned restore or waits for the
// owner. If an owner disappears, exactly one surviving replica claims recovery
// and reapplies the idempotent database postconditions without replaying restore.
func coordinateRestore(
	ctx context.Context,
	dbURL string,
	pool *pgxpool.Pool,
	restores *restorectl.Controller,
	job restorectl.Job,
) (bool, error) {
	if job.OwnerInstance == restores.InstanceID() {
		return executeBrowserRestore(ctx, dbURL, pool, restores, job)
	}
	for {
		terminal, err := restores.WaitTerminal(ctx, job.ID)
		if err == nil {
			if terminal.Phase == restorectl.PhaseFailed {
				slog.Warn("restore coordinated by another replica failed",
					"job", terminal.ID, "error", terminal.ErrorMessage)
			}
			return true, nil
		}
		if !errors.Is(err, restorectl.ErrCoordinatorLost) {
			return false, err
		}
		claimed, claimErr := restores.ClaimRecovery(ctx, terminal)
		if claimErr != nil {
			return false, claimErr
		}
		if !claimed {
			continue
		}
		if err := recoverInterruptedRestore(ctx, dbURL, pool, restores, terminal); err != nil {
			return false, err
		}
		return true, nil
	}
}

func shutdownServer(
	srv *http.Server,
	lifecycle *lifecycleHandler,
	generation *appGeneration,
) error {
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancelDrain()
	gateErr := lifecycle.EnterMaintenance(drainCtx, "")
	workerErr := generation.Drain(drainCtx)

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelShutdown()
	return errors.Join(gateErr, workerErr, srv.Shutdown(shutdownCtx))
}

// executeBrowserRestore runs only after the HTTP admission gate is closed, all
// generation workers are stopped, and this replica has released its shared lease.
// The returned safe flag means post-restore invariants were re-established and it
// is permissible to rebuild the application generation even when restoreErr is not nil.
func executeBrowserRestore(
	ctx context.Context,
	dbURL string,
	pool *pgxpool.Pool,
	restores *restorectl.Controller,
	job restorectl.Job,
) (safe bool, restoreErr error) {
	path, key, ok := restores.LocalSecret(job.ID)
	if !ok {
		return false, errors.New("restore archive secret is unavailable on owning instance")
	}
	defer restores.ForgetLocal(job.ID)
	if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseDraining); err != nil {
		return false, err
	}
	lease, err := database.AcquireRestoreLease(ctx, dbURL)
	if err != nil {
		return false, fmt.Errorf("wait for exclusive restore lease: %w", err)
	}
	release := func() error {
		if lease == nil {
			return nil
		}
		err := lease.Release()
		lease = nil
		return err
	}

	pool.Reset()
	// The application is drained: no link can be issued or revoked until restart.
	live := handlers.CaptureLiveLinks(ctx, pool)
	// The guard reference is stored in parkrr_control before the replacement, so a
	// replica that recovers this job after a crash checks against the same
	// reference; without one the restore does not start.
	guards, err := database.CaptureGuards(ctx, pool)
	if err == nil {
		err = database.BeginRestoreRepair(ctx, pool, job.ID, guards)
	}
	if err != nil {
		slog.Error("browser restore refused before replacing the database", "job", job.ID, "err", err)
		auditRestoreOutcome(ctx, pool, job,
			"browser database restore refused: the guard reference could not be recorded")
		finishErr := restores.Finish(ctx, job.ID, restorectl.PhaseFailed,
			"Die Wiederherstellung wurde nicht gestartet: der Schutz der Datenbank ließ sich nicht festhalten. Der bisherige Datenstand bleibt erhalten.")
		return true, errors.Join(err, finishErr, release())
	}
	if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseRestoring); err != nil {
		return false, errors.Join(err, release())
	}
	restoreCtx, cancelRestore := context.WithTimeout(ctx, browserRestoreExecutionTimeout)
	// Pruned inside the restore transaction, so it commits or rolls back with it;
	// the same holds for the mark that the replacement committed.
	restoreErr = backup.RestoreFileThen(restoreCtx, dbURL, path, key,
		live.RestoreEpilogue()+"\n"+database.RestoreCommitStatement(job.ID))
	cancelRestore()
	pool.Reset()
	if restoreErr != nil {
		slog.Error("browser restore failed; verifying the unchanged/rolled-back database", "job", job.ID, "err", restoreErr)
		if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseRecovering); err != nil {
			return false, errors.Join(restoreErr, err, release())
		}
	} else if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseMigrating); err != nil {
		return false, errors.Join(err, release())
	}

	if err := repairRestoredDatabase(ctx, pool, restores, job, live); err != nil {
		// Keep the job active. A restarted or surviving replica will claim recovery
		// after the heartbeat expires; readiness must never return before repair.
		return false, errors.Join(restoreErr, err, release())
	}
	if restoreErr != nil {
		auditRestoreOutcome(ctx, pool, job,
			"browser database restore failed; database invariants verified")
		finishErr := restores.Finish(ctx, job.ID, restorectl.PhaseFailed,
			"Wiederherstellung fehlgeschlagen; die Datenbank wurde geprüft und bleibt betriebsbereit.")
		return true, errors.Join(restoreErr, finishErr, release())
	}
	auditRestoreOutcome(ctx, pool, job,
		"browser database restore completed by "+job.RequestedBy)
	if err := restores.Finish(ctx, job.ID, restorectl.PhaseComplete, ""); err != nil {
		return false, errors.Join(err, release())
	}
	return true, release()
}

// recoverInterruptedRestore handles the deliberately ambiguous crash window around
// pg_restore commit. It never repeats the destructive restore. Instead it obtains
// the exclusive lease, reapplies every idempotent postcondition and only then lets
// replicas serve again.
func recoverInterruptedRestore(
	ctx context.Context,
	dbURL string,
	pool *pgxpool.Pool,
	restores *restorectl.Controller,
	job restorectl.Job,
) error {
	stopHeartbeat := restores.StartHeartbeat(ctx, job.ID)
	defer stopHeartbeat()
	lease, err := database.AcquireRestoreLease(ctx, dbURL)
	if err != nil {
		return fmt.Errorf("acquire restore recovery lease: %w", err)
	}
	pool.Reset()
	if job.Phase == restorectl.PhaseQueued || job.Phase == restorectl.PhaseDraining {
		// The owner never crossed the explicit PhaseRestoring boundary, so no
		// pg_restore process was started. Preserve sessions and application data;
		// only close the abandoned job after proving the current schema is readable.
		var migrationCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM schema_migrations`).Scan(&migrationCount); err != nil {
			return errors.Join(fmt.Errorf("verify database after pre-restore interruption: %w", err), lease.Release())
		}
		if migrationCount == 0 {
			return errors.Join(errors.New("verify database after pre-restore interruption: no migrations"), lease.Release())
		}
		if err := database.FinishRestoreRepair(ctx, pool, job.ID); err != nil {
			return errors.Join(err, lease.Release())
		}
		restores.RemoveRecoveredArchive(job)
		auditRestoreOutcome(ctx, pool, job,
			"browser database restore interrupted before database replacement")
		finishErr := restores.Finish(ctx, job.ID, restorectl.PhaseFailed,
			"Der Restore-Prozess wurde vor der Datenbankänderung unterbrochen; der bisherige Datenstand blieb erhalten.")
		return errors.Join(finishErr, lease.Release())
	}
	// Which links were live before the interrupted restore is unknown here: the
	// zero LiveLinks revokes every restored link (fail closed). The guard reference
	// and whether the replacement committed come from parkrr_control.
	repairErr := repairRestoredDatabase(ctx, pool, restores, job, handlers.LiveLinks{})
	if repairErr != nil {
		return errors.Join(repairErr, lease.Release())
	}
	restores.RemoveRecoveredArchive(job)
	auditRestoreOutcome(ctx, pool, job,
		"interrupted browser database restore recovered; verify restored data")
	finishErr := restores.Finish(ctx, job.ID, restorectl.PhaseFailed,
		"Der Restore-Prozess wurde unterbrochen. Die Datenbank wurde repariert und geprüft; bitte den Datenstand kontrollieren.")
	return errors.Join(finishErr, lease.Release())
}

func repairRestoredDatabase(
	ctx context.Context,
	pool *pgxpool.Pool,
	restores *restorectl.Controller,
	job restorectl.Job,
	live handlers.LiveLinks,
) error {
	if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseMigrating); err != nil {
		return err
	}
	if err := database.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("migrate restored database: %w", err)
	}
	rep, recorded, err := database.LoadRestoreRepair(ctx, pool, job.ID)
	if err != nil {
		return err
	}
	if !recorded {
		// A job started by an older release: no reference, and whether the
		// replacement committed is unknown. Verify without a reference and hold
		// queued mail (fail closed), as that release did.
		rep = database.RestoreRepair{ID: job.ID, Committed: true}
	}
	// The archive's SQL ran as the owner: put the guard triggers and the release's
	// functions back exactly as the running release had them and refuse foreign
	// SECURITY DEFINER functions or schemas before anything else touches the
	// restored data. A refusal keeps the job active; a recovering replica checks
	// against the same stored reference, so it cannot turn into acceptance.
	if err := database.ReassertGuards(ctx, pool, rep.Guards); err != nil {
		return fmt.Errorf("verify restored guards: %w", err)
	}
	if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhasePurgingSessions); err != nil {
		return err
	}
	if _, err := pool.Exec(ctx, `DELETE FROM sessions`); err != nil {
		return fmt.Errorf("purge restored sessions: %w", err)
	}
	post := handlers.New(pool)
	if err := post.ReapplyLiveLinks(ctx, live); err != nil {
		return err
	}
	if err := post.BackfillPeriodPayments(ctx); err != nil {
		return fmt.Errorf("backfill restored period payments: %w", err)
	}
	if replay, err := post.ReapplyErasures(ctx); err != nil {
		return err
	} else if replay.Persons > 0 {
		slog.Info("restore: erasures re-applied", "persons", replay.Persons,
			"review_signatures", replay.ReviewSignatures, "review_attachments", replay.ReviewAttachments)
	}
	// Only mail that came out of the archive is held. After a rolled-back restore
	// the outbox is the live one and keeps being delivered.
	if rep.Committed {
		if n, err := post.HoldRestoredMail(ctx); err != nil {
			return err
		} else if n > 0 {
			slog.Warn("restore: restored queued mail held for review", "mails", n)
		}
	}
	if err := restores.UpdatePhase(ctx, job.ID, restorectl.PhaseVerifying); err != nil {
		return err
	}
	var sessions int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions`).Scan(&sessions); err != nil {
		return fmt.Errorf("verify restored sessions: %w", err)
	}
	if sessions != 0 {
		return fmt.Errorf("verify restored sessions: found %d rows", sessions)
	}
	var migrationCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM schema_migrations`).Scan(&migrationCount); err != nil {
		return fmt.Errorf("verify restored migrations: %w", err)
	}
	if migrationCount == 0 {
		return errors.New("verify restored migrations: no applied migrations")
	}
	return database.FinishRestoreRepair(ctx, pool, job.ID)
}

func auditRestoreOutcome(
	ctx context.Context,
	pool *pgxpool.Pool,
	job restorectl.Job,
	summary string,
) {
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	handlers.New(pool).AuditSystem(auditCtx, "restore", "system", 0, summary,
		map[string]any{"source": job.SourceName, "sha256": job.ChecksumSHA256,
			"backup_created": job.BackupCreated, "entries": job.ArchiveEntries})
}
