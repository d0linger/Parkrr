package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	promcollectors "github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/preining/parkrr/internal/database"
	"github.com/preining/parkrr/internal/handlers"
	"github.com/preining/parkrr/internal/worker"
)

func writeJSONStatus(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// Build-time version, injected via -ldflags "-X ...Version=...". Surfaced at
// /healthz so a deployment can confirm exactly what is running.
var Version = "dev"

var (
	auditRetentionLastAttempt atomic.Int64
	auditRetentionLastSuccess atomic.Int64
	auditRetentionFailed      atomic.Bool
)

var (
	httpRequests = prometheus.NewCounterVec(
		prometheus.CounterOpts{
			Name: "parkrr_http_requests_total",
			Help: "Total HTTP requests by route, method and status.",
		},
		[]string{"route", "method", "status"},
	)
	httpDuration = prometheus.NewHistogramVec(
		prometheus.HistogramOpts{
			Name:    "parkrr_http_request_duration_seconds",
			Help:    "HTTP request latency by route and method.",
			Buckets: prometheus.DefBuckets,
		},
		[]string{"route", "method"},
	)
)

// registerMetrics registers all collectors on a fresh registry and returns it.
// A dedicated registry (rather than the global default) keeps the metrics
// deterministic and avoids duplicate-registration panics in tests.
func registerMetrics(pool *pgxpool.Pool) *prometheus.Registry {
	reg := prometheus.NewRegistry()
	reg.MustRegister(httpRequests, httpDuration)
	reg.MustRegister(collectors(pool)...)
	reg.MustRegister(
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "parkrr_audit_retention_last_success_timestamp_seconds",
			Help: "Unix timestamp of the last successful audit-retention run.",
		}, func() float64 { return float64(auditRetentionLastSuccess.Load()) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{
			Name: "parkrr_audit_retention_failed",
			Help: "Whether the most recent audit-retention run failed (1) or succeeded (0).",
		}, func() float64 {
			if auditRetentionFailed.Load() {
				return 1
			}
			return 0
		}),
	)
	// Prozess- und Laufzeitmetriken des Go-Clients. Bei der eigenen Registry (statt
	// der globalen Standardregistry) kommen sie NICHT von selbst mit — und
	// ops/prometheus-alerts.yml wertet genau sie aus: die Neustartschleifen-Regel
	// fragt process_start_time_seconds ab. Ohne diese Zeilen lief sie über einen
	// leeren Vektor und konnte nie ausloesen: ein Waechter, der schweigt, weil es
	// nichts zu sehen gibt, und nicht, weil alles in Ordnung ist.
	reg.MustRegister(
		promcollectors.NewProcessCollector(promcollectors.ProcessCollectorOpts{}),
		promcollectors.NewGoCollector(),
	)
	return reg
}

// collectors exposes pgx pool statistics: point-in-time gauges (acquired / idle /
// total / max) plus cumulative counters (acquire count, empty and canceled
// acquires, total acquire-wait) so pool saturation and acquire latency can be
// alerted on, not just current usage (finding M-21).
func collectors(pool *pgxpool.Pool) []prometheus.Collector {
	gauge := func(name, help string, f func(*pgxpool.Stat) float64) prometheus.Collector {
		return prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: name, Help: help},
			func() float64 { return f(pool.Stat()) })
	}
	counter := func(name, help string, f func(*pgxpool.Stat) float64) prometheus.Collector {
		return prometheus.NewCounterFunc(prometheus.CounterOpts{Name: name, Help: help},
			func() float64 { return f(pool.Stat()) })
	}
	return []prometheus.Collector{
		gauge("parkrr_db_pool_acquired_conns", "Currently acquired database connections.",
			func(s *pgxpool.Stat) float64 { return float64(s.AcquiredConns()) }),
		gauge("parkrr_db_pool_idle_conns", "Currently idle database connections.",
			func(s *pgxpool.Stat) float64 { return float64(s.IdleConns()) }),
		gauge("parkrr_db_pool_total_conns", "Total connections (idle + in-use + constructing).",
			func(s *pgxpool.Stat) float64 { return float64(s.TotalConns()) }),
		gauge("parkrr_db_pool_max_conns", "Maximum size of the connection pool.",
			func(s *pgxpool.Stat) float64 { return float64(s.MaxConns()) }),
		counter("parkrr_db_pool_acquire_total", "Cumulative successful connection acquisitions.",
			func(s *pgxpool.Stat) float64 { return float64(s.AcquireCount()) }),
		counter("parkrr_db_pool_empty_acquire_total", "Cumulative acquisitions that had to wait for a connection.",
			func(s *pgxpool.Stat) float64 { return float64(s.EmptyAcquireCount()) }),
		counter("parkrr_db_pool_canceled_acquire_total", "Cumulative acquisitions canceled by their context.",
			func(s *pgxpool.Stat) float64 { return float64(s.CanceledAcquireCount()) }),
		counter("parkrr_db_pool_acquire_duration_seconds_total", "Cumulative time spent waiting to acquire connections.",
			func(s *pgxpool.Stat) float64 { return s.AcquireDuration().Seconds() }),
	}
}

// metricsMiddleware records request count and latency, labeled by the matched
// route pattern (low cardinality — path IDs are collapsed to "{id}").
func metricsMiddleware(mux *http.ServeMux, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := "other"
		if _, pattern := mux.Handler(r); pattern != "" {
			route = pattern
		}
		start := time.Now()
		method := r.Method
		switch method {
		case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut,
			http.MethodPatch, http.MethodDelete, http.MethodConnect, http.MethodOptions, http.MethodTrace:
		default:
			method = "other"
		}
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		httpDuration.WithLabelValues(route, method).Observe(time.Since(start).Seconds())
		httpRequests.WithLabelValues(route, method, strconv.Itoa(rec.status)).Inc()
	})
}

// health wires liveness, readiness and metrics endpoints onto the mux.
// metricsToken, when non-empty, is required as a Bearer token to scrape
// /metrics. When empty and requireAuth is false the endpoint is served open
// (suitable for a private network) but a startup warning is logged so the
// exposure is never silent; when requireAuth is true it is not registered at
// all (fail closed) — finding P-05.
func registerObservability(mux *http.ServeMux, pool *pgxpool.Pool, metricsToken string, requireAuth bool) {
	// Liveness: the process is up. Never touches the database.
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSONStatus(w, http.StatusOK, map[string]string{"status": "ok", "version": Version})
	})

	// Readiness: can we serve traffic? Pings the database.
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := pool.Ping(ctx); err != nil {
			writeJSONStatus(w, http.StatusServiceUnavailable,
				map[string]string{"status": "unavailable", "reason": "database unreachable"})
			return
		}
		state := "ok"
		lastAttempt := auditRetentionLastAttempt.Load()
		lastSuccess := auditRetentionLastSuccess.Load()
		if auditRetentionFailed.Load() || (lastAttempt > 0 && lastSuccess > 0 && time.Since(time.Unix(lastSuccess, 0)) > 24*time.Hour) {
			state = "degraded"
		}
		writeJSONStatus(w, http.StatusOK, map[string]string{"status": "ready", "audit_retention": state})
	})

	if metricsToken == "" && requireAuth {
		// Fail closed: an operator asked for authenticated metrics but supplied no
		// token, so do not expose the endpoint at all.
		slog.Info("/metrics not registered: PARKRR_METRICS_TOKEN is empty and PARKRR_METRICS_REQUIRE_AUTH is on (default, finding P-05)")
		return
	}
	if metricsToken == "" {
		slog.Warn("/metrics is served WITHOUT authentication (PARKRR_METRICS_REQUIRE_AUTH=false, no token): " +
			"anyone who can reach this port can read them. Set PARKRR_METRICS_TOKEN instead (finding P-05).")
	}
	reg := registerMetrics(pool)
	promHandler := promhttp.HandlerFor(reg, promhttp.HandlerOpts{})
	mux.Handle("GET /metrics", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if metricsToken != "" && subtle.ConstantTimeCompare(
			[]byte(r.Header.Get("Authorization")), []byte("Bearer "+metricsToken)) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		promHandler.ServeHTTP(w, r)
	}))
}

// startFlatRateArchival runs a background loop that archives vehicles whose
// Pauschalen have all ended AND been fully paid, tidying finished-and-settled
// agreements out of the active lists. It sweeps once at startup and hourly.
func startFlatRateArchival(h *handlers.Handler, stop <-chan struct{}) {
	parent, cancelWorker := worker.UntilStop(stop)
	defer cancelWorker()
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	sweep := func() {
		ctx, cancel := context.WithTimeout(parent, 30*time.Second)
		defer cancel()
		if n, err := h.ArchiveSettledExpiredVehicles(ctx, 0); err != nil {
			slog.Warn("flat-rate archival failed", "err", err)
		} else if n > 0 {
			slog.Info("archived vehicles of finished Pauschalen", "count", n)
		}
	}
	sweep() // once at startup
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			sweep()
		}
	}
}

// startPrepaidBooking books the payment for periods that were paid in advance, once
// they are complete: at startup, then hourly. A period in a closed tax year stays
// unbooked; that is reported when the number changes, not every hour.
func startPrepaidBooking(h *handlers.Handler, stop <-chan struct{}) {
	parent, cancelWorker := worker.UntilStop(stop)
	defer cancelWorker()
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	reported := 0
	sweep := func() {
		ctx, cancel := context.WithTimeout(parent, 2*time.Minute)
		defer cancel()
		booked, skipped, err := h.BookPrepaidPeriods(ctx)
		if booked > 0 {
			slog.Info("booked prepaid periods", "count", booked)
		}
		if err != nil {
			slog.Warn("prepaid period booking failed", "err", err)
			return
		}
		if skipped != reported {
			slog.Warn("prepaid periods not booked: closed tax year", "count", skipped)
			reported = skipped
		}
	}
	sweep() // once at startup
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			sweep()
		}
	}
}

// startOccupancySnapshot records today's occupancy KPIs into occupancy_snapshots
// on a background loop — once at startup, then hourly (the upsert is idempotent
// per day). Writing the snapshot here rather than from the dashboard GET keeps that
// request a pure read (finding L-02) and captures the trend even on days nobody
// opens the dashboard.
func startOccupancySnapshot(h *handlers.Handler, stop <-chan struct{}) {
	parent, cancelWorker := worker.UntilStop(stop)
	defer cancelWorker()
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	snap := func() {
		ctx, cancel := context.WithTimeout(parent, 30*time.Second)
		defer cancel()
		if err := h.RecordOccupancySnapshot(ctx); err != nil {
			slog.Warn("occupancy snapshot failed", "err", err)
		}
	}
	snap() // once at startup
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			snap()
		}
	}
}

// auditFn records the sweep itself. Declared here rather than imported from
// internal/backup so the two schedulers stay independent of each other.
type auditFn func(ctx context.Context, action, entity string, id int64, summary string, changes any)

// StartAuditRetention periodically prunes audit entries. It runs until stop is
// closed. rec (may be nil) records the sweep in the trail itself.
//
// keep is the long window and shortKeep the auth/ops-noise window, and they are
// INDEPENDENT: keep <= 0 disables the long window only, so the short tier keeps
// running. Retention is off entirely only when both are <= 0. (This doc used to
// say "keep <= 0 disables retention", which was true before the short tier existed
// and is now contradicted by the guard below.)
func StartAuditRetention(pool *pgxpool.Pool, keep, shortKeep time.Duration, stop <-chan struct{}, rec auditFn) {
	parent, cancelWorker := worker.UntilStop(stop)
	defer cancelWorker()
	// The two windows are independent knobs: "keep the trail forever, but do not
	// hoard a year of login rows" is a legitimate setting (keep=0, shortKeep=365).
	// Returning on keep<=0 alone would silently disable the short tier too.
	if keep <= 0 && shortKeep <= 0 {
		return
	}
	ticker := time.NewTicker(6 * time.Hour)
	defer ticker.Stop()
	prune := func() {
		auditRetentionLastAttempt.Store(time.Now().Unix())
		// Generous budget: PruneAuditLog commits per batch, so a run that does not
		// finish inside it keeps everything it already removed and simply resumes on
		// the next tick. The deadline bounds one run, it does not discard its work.
		ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
		defer cancel()
		n, err := database.PruneAuditLog(ctx, pool, keep, shortKeep)
		// Never silent: retention failing is how an audit table grows without bound,
		// and the previous `_, _ =` meant a permanently failing prune looked exactly
		// like a working one.
		switch {
		case err != nil:
			auditRetentionFailed.Store(true)
			slog.Warn("audit retention: prune failed", "pruned", n, "err", err)
		case n > 0:
			auditRetentionFailed.Store(false)
			auditRetentionLastSuccess.Store(time.Now().Unix())
			slog.Info("audit retention: pruned expired entries", "pruned", n)
		default:
			auditRetentionFailed.Store(false)
			auditRetentionLastSuccess.Store(time.Now().Unix())
		}
		// The sweep is the ONLY path allowed to remove rows from an append-only table,
		// so its own entry is what keeps a shrinking trail explainable. Keyed on rows
		// actually removed, NOT on a clean return: PruneAuditLog commits per batch, so a
		// run that deletes 1.5M rows and then hits the deadline returns both a count and
		// an error. Skipping the entry there would leave the largest deletions — the ones
		// that most need explaining — unrecorded. A no-op sweep still writes nothing,
		// otherwise the six-hourly tick becomes the noise retention exists to remove.
		if n > 0 && rec != nil {
			// A fresh, bounded context. The prune above may well have ENDED because ctx
			// expired — that is the partial-progress case this entry exists to explain —
			// and writing the explanation through the same dead context would drop it.
			wctx, wcancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer wcancel()
			summary := fmt.Sprintf("Aufbewahrung: %d abgelaufene Audit-Einträge entfernt", n)
			if err != nil {
				summary += " (Lauf vorzeitig beendet)"
			}
			changes := map[string]any{"pruned_rows": n, "completed": err == nil}
			// A disabled window is nil, not 0: recording keep_days 0 for "keep forever"
			// inverts the policy in the very row meant to justify the deletion.
			if keep > 0 {
				changes["keep_days"] = int(keep.Hours() / 24)
			}
			if shortKeep > 0 {
				changes["short_keep_days"] = int(shortKeep.Hours() / 24)
			}
			rec(wctx, "delete", "audit_log", 0, summary, handlers.AuditValues(changes))
		}
	}
	prune() // once at startup
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			prune()
		}
	}
}
