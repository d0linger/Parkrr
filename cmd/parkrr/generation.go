package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/backup"
	"github.com/preining/parkrr/internal/config"
	"github.com/preining/parkrr/internal/handlers"
	"github.com/preining/parkrr/internal/mail"
	"github.com/preining/parkrr/internal/restorectl"
	"github.com/preining/parkrr/internal/server"
)

// appGeneration contains every component that may access the application schema.
// It can be drained and discarded while the process-lifetime listener and restore
// controller remain available.
type appGeneration struct {
	handler http.Handler
	api     *handlers.Handler
	stop    chan struct{}
	once    sync.Once
	workers sync.WaitGroup
}

func startAppGeneration(
	pool, maintenance *pgxpool.Pool,
	authMgr *auth.Manager,
	webAuthn *auth.WebAuthnService,
	cfg *config.Config,
	s3 backup.S3Config,
	mailer mail.Sender,
	restores *restorectl.Controller,
) (*appGeneration, error) {
	g := &appGeneration{stop: make(chan struct{})}
	startWorker := func(fn func()) {
		g.workers.Add(1)
		go func() {
			defer g.workers.Done()
			fn()
		}()
	}

	handler, apiHandler, err := server.New(pool, authMgr, webAuthn,
		cfg.RateLimitPerMin, cfg.MetricsToken, cfg.MetricsRequireAuth,
		cfg.CheckBreachedPasswords, cfg.FailClosedOnBreach, cfg.BackupKey,
		cfg.DatabaseURL, cfg.BackupDir, s3, mailer, cfg.PublicBaseURL,
		g.stop, startWorker)
	if err != nil {
		drainCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		return nil, errors.Join(err, g.Drain(drainCtx))
	}
	apiHandler.Restore = restores
	apiHandler.TaxWritesEnabled = cfg.TaxWritesEnabled
	apiHandler.TaxExportMaxReceiptBytes = cfg.TaxExportMaxReceiptBytes
	apiHandler.Readiness = handlers.ReadinessConfig{
		SMTPFromConfigured: strings.TrimSpace(cfg.SMTPFrom) != "",
		Require2FA:         cfg.Require2FA,
		WebAuthnConfigured: webAuthn != nil && webAuthn.Enabled(),
		TimeZone:           cfg.TimeZone,
		AutoInvoiceCron:    cfg.AutoInvoiceCron,
	}
	if cfg.PasskeyOnly {
		apiHandler.PasskeyOnly = true
	}
	apiHandler.BootstrapAdminUsername = cfg.AdminUsername

	sysAudit := apiHandler.AuditSystem
	backup.SetAuditor(sysAudit)
	var backupAlert backup.Alerter
	if mailer.Enabled() && len(cfg.AlertEmail) > 0 {
		to := cfg.AlertEmail
		backupAlert = func(ctx context.Context, subject, body string) {
			sendCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			if err := mailer.Send(sendCtx, to, subject, body); err != nil {
				slog.Error("backup alert e-mail failed", "err", err)
			}
		}
	}

	if cfg.BackupKey != "" && (cfg.BackupDir != "" || s3.Enabled()) {
		startWorker(func() {
			backup.StartScheduler(g.stop, pool, cfg.DatabaseURL, cfg.BackupKey,
				cfg.BackupDir, s3, backupAlert)
		})
	}
	startWorker(func() { server.StartExpiryCleanup(pool, authMgr, g.stop) })
	startWorker(func() { server.StartAutoInvoice(pool, apiHandler, cfg.AutoInvoiceCron, g.stop) })
	// Mail-Warteschlange: der Kanal entsteht VOR dem Start, damit ein Klick auf
	// „Per Mail senden“ den Lauf auch in den ersten Sekunden sofort weckt.
	apiHandler.OutboxKick = make(chan struct{}, 1)
	startWorker(func() { server.StartMailQueue(apiHandler, g.stop) })
	startWorker(func() {
		server.StartAuditRetention(maintenance,
			time.Duration(cfg.AuditRetentionDays)*24*time.Hour,
			time.Duration(cfg.AuditRetentionShortDays)*24*time.Hour,
			g.stop, sysAudit)
	})

	g.handler = handler
	g.api = apiHandler
	return g, nil
}

func (g *appGeneration) stopWorkers() {
	if g != nil {
		g.once.Do(func() { close(g.stop) })
	}
}

func (g *appGeneration) Drain(ctx context.Context) error {
	if g == nil {
		return nil
	}
	g.stopWorkers()
	done := make(chan struct{})
	go func() {
		g.workers.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func newMailer(pool *pgxpool.Pool, cfg *config.Config) mail.Sender {
	sender := mail.New(mail.Config{
		Host: cfg.SMTPHost, Port: cfg.SMTPPort,
		Username: cfg.SMTPUsername, Password: cfg.SMTPPassword,
		From: cfg.SMTPFrom, FromName: cfg.SMTPFromName, TLS: cfg.SMTPTLS,
	})
	return mail.WithLog(sender, func(personID int64, to []string, subject string, ok bool, sendErr error) {
		logCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		errText := ""
		if sendErr != nil {
			errText = sendErr.Error()
		}
		// Serialize customer delivery logging with erasure. If erasure won, retain
		// only the outcome. A canceled sender context cannot cancel this write.
		if _, err := pool.Exec(logCtx,
			`WITH owner AS (
				SELECT id FROM persons WHERE id=$5 AND NOT anonymized FOR SHARE
			)
			INSERT INTO mail_log (recipients, subject, ok, error, person_id)
			SELECT CASE WHEN visible THEN $1 ELSE 'anonymisiert' END,
			       CASE WHEN visible THEN $2 ELSE 'anonymisiert' END,
			       $3, CASE WHEN visible THEN $4 ELSE '' END, id
			FROM (SELECT ($5::bigint=0 OR id IS NOT NULL) AS visible, id
			      FROM (VALUES (1)) AS one(n) LEFT JOIN owner ON true) delivery`,
			strings.Join(to, ", "), subject, ok, errText, personID); err != nil {
			slog.Warn("mail_log write failed", "err", err)
		}
	})
}
