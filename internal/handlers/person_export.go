package handlers

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/backup"
)

// Datenauskunft nach Art. 15 DSGVO (Ausbau 28): alles, was Parkrr zu einer Person
// speichert, in einem ZIP. Das Gegenstück zur Anonymisierung (Art. 17). Nur für Admins;
// der Vorgang steht im Änderungsprotokoll. Tabellen mit person_id sind in
// personExportTables aufgeführt, ein Test hält die Liste vollständig.

// personExportSection ist eine JSON-Datei im Paket. SQL liefert eine JSON-Zeile je Datensatz.
type personExportSection struct {
	File  string
	Table string
	SQL   string
}

// Migration 076 backfilled vehicle documents from the owner on upgrade day.
// Migration 077 began after 076 committed, so rows created after that timestamp
// have an insertion-time snapshot. A missing migration record fails closed.
const recordedOwnerSince = `(SELECT applied_at FROM schema_migrations WHERE version='077_billing_fixes.sql')`

const recordedHandovers = `(SELECT * FROM handover_protocols WHERE created_at > ` + recordedOwnerSince + `)`
const recordedAttachments = `(SELECT * FROM attachments WHERE person_id IS NOT NULL OR created_at > ` + recordedOwnerSince + `)`
const attachmentBelongsToPerson = `(person_id=$1 OR (person_id IS NULL AND owner_person_id=$1))`
const recordedPhotos = `(SELECT ph.* FROM vehicle_photos ph WHERE ph.handover_id IS NULL OR EXISTS
	(SELECT 1 FROM ` + recordedHandovers + ` ho WHERE ho.id=ph.handover_id AND ho.person_id=ph.owner_person_id))`

// Spalten mit Geheimnissen oder Binärdaten fehlen im JSON (to_jsonb(t) - '…'); die
// Binärdaten (Fotos, Anhänge, PDFs) liegen als eigene Dateien im Paket.
var personExportSections = []personExportSection{
	{"stammdaten.json", "persons", `SELECT to_jsonb(t) FROM persons t WHERE t.id = $1`},
	{"gefaehrte.json", "vehicles", `SELECT to_jsonb(t) FROM vehicles t WHERE t.person_id = $1 ORDER BY t.id`},
	{"pauschalen.json", "flat_rate_periods", `SELECT to_jsonb(t) FROM flat_rate_periods t WHERE t.person_id = $1 ORDER BY t.id`},
	{"zusatzkosten.json", "charges", `SELECT to_jsonb(t) - 'idempotency_key' - 'request_fingerprint' - 'idempotency_actor' FROM charges t WHERE t.person_id = $1 ORDER BY t.id`},
	{"wiederkehrende_kosten.json", "recurring_charges", `SELECT to_jsonb(t) - 'idempotency_key' - 'request_fingerprint' - 'idempotency_actor' FROM recurring_charges t WHERE t.person_id = $1 ORDER BY t.id`},
	{"zahlungen.json", "payments", `SELECT to_jsonb(t) - 'idempotency_key' - 'request_fingerprint' FROM payments t WHERE t.person_id = $1 ORDER BY t.id`},
	{"rechnungen.json", "invoices", `SELECT to_jsonb(t) FROM invoices t WHERE t.person_id = $1 ORDER BY t.id`},
	{"rechnungspositionen.json", "invoice_items", `SELECT to_jsonb(t) FROM invoice_items t WHERE t.invoice_id IN (SELECT id FROM invoices WHERE person_id = $1) ORDER BY t.invoice_id, t.pos`},
	{"zahlungserinnerungen.json", "invoice_reminders", `SELECT to_jsonb(t) FROM invoice_reminders t WHERE t.invoice_id IN (SELECT id FROM invoices WHERE person_id = $1) ORDER BY t.id`},
	{"uebergaben.json", "handover_protocols", `SELECT to_jsonb(m) FROM (SELECT id, vehicle_id, direction, notes, signer_name, created_at, created_by, person_id, damages, signature IS NOT NULL AS hat_unterschrift FROM ` + recordedHandovers + ` h WHERE person_id=$1) m ORDER BY id`},
	{"fotos.json", "vehicle_photos", `SELECT to_jsonb(m) FROM (SELECT id, vehicle_id, filename, content_type, byte_size, created_at, sort_order, handover_id, view, owner_person_id FROM ` + recordedPhotos + ` p WHERE owner_person_id=$1) m ORDER BY id`},
	{"anhaenge.json", "attachments", `SELECT to_jsonb(m) FROM (SELECT id, person_id, vehicle_id, filename, content_type, byte_size, created_at, owner_person_id FROM ` + recordedAttachments + ` a WHERE ` + attachmentBelongsToPerson + `) m ORDER BY id`},
	{"kundenwuensche.json", "portal_requests", `SELECT to_jsonb(t) FROM portal_requests t WHERE t.person_id = $1 ORDER BY t.id`},
	{"kundenzugang.json", "self_service_tokens", `SELECT to_jsonb(t) - 'token_hash' FROM self_service_tokens t WHERE t.person_id = $1 ORDER BY t.id`},
	{"stellplatz_verlauf.json", "spot_occupancy_history", `SELECT to_jsonb(t) FROM spot_occupancy_history t WHERE t.person_id = $1 ORDER BY t.id`},
	{"mail_protokoll.json", "mail_log", `SELECT jsonb_build_object('sent_at', sent_at, 'recipients', recipients, 'subject', subject, 'ok', ok, 'error', error) FROM mail_log WHERE person_id=$1 ORDER BY sent_at, id`},
	{"mail_warteschlange.json", "mail_outbox", `SELECT to_jsonb(m) FROM (SELECT id, kind, ref_id, person_id, level, recipient, subject, body, attachment_name, status, attempts, next_attempt_at, claimed_at, last_error, created_at, sent_at FROM mail_outbox WHERE person_id=$1) m ORDER BY id`},
	{"zugangsmittel.json", "access_media_loans", `SELECT to_jsonb(t) || jsonb_build_object('art', m.kind, 'nummer', m.label) FROM access_media_loans t JOIN access_media m ON m.id = t.medium_id WHERE t.person_id = $1 ORDER BY t.id`},
	{"kautionen.json", "deposits", `SELECT to_jsonb(t) - 'idempotency_actor' - 'idempotency_key' - 'request_fingerprint' FROM deposits t WHERE t.person_id = $1 ORDER BY t.id`},
	{"kontobuchungen.json", "bank_transactions", `SELECT to_jsonb(t) FROM bank_transactions t WHERE t.person_id = $1 ORDER BY t.id`},
	{"vertragsannahmen.json", "contract_acceptances", `SELECT to_jsonb(t) || jsonb_build_object('version', c.version, 'titel', c.title) FROM contract_acceptances t JOIN contract_templates c ON c.id = t.template_id WHERE t.person_id = $1 ORDER BY t.id`},
	{"warteliste.json", "waitlist", `SELECT to_jsonb(t) FROM waitlist t WHERE t.person_id=$1 AND t.status='uebernommen' AND NOT t.ownership_review_required ORDER BY t.id`},
	{"status_verlauf.json", "vehicle_status_history", `SELECT to_jsonb(t) FROM vehicle_status_history t WHERE t.owner_person_id = $1 ORDER BY t.id`},
	{"serviceaufgaben.json", "service_task_log", `SELECT to_jsonb(t) FROM service_task_log t WHERE t.owner_person_id = $1 ORDER BY t.id`},
	{"ruhezeiten.json", "vehicle_pauses", `SELECT to_jsonb(t) FROM vehicle_pauses t WHERE t.owner_person_id = $1 ORDER BY t.id`},
	{"preisaenderungen.json", "vehicle_rate_changes", `SELECT to_jsonb(t) FROM vehicle_rate_changes t WHERE t.owner_person_id = $1 ORDER BY t.id`},
	{"vertragsende_hinweise.json", "contract_end_notices", `SELECT to_jsonb(t) FROM contract_end_notices t WHERE t.owner_person_id = $1`},
	{"aenderungsprotokoll.json", "audit_log", `WITH events AS (
		SELECT a AS entry,
		       COALESCE(a.vehicle_owner_id::text, a.changes #>> '{person_id,new}') AS next_owner,
		       COALESCE(a.vehicle_previous_owner_id::text, a.changes #>> '{person_id,old}') AS prior_owner
		FROM audit_log a
		WHERE (a.entity='person' AND a.entity_id=$1) OR
		      (a.entity='vehicle' AND a.entity_id IS NOT NULL AND (a.vehicle_owner_id=$1 OR a.vehicle_previous_owner_id=$1
		          OR (a.vehicle_owner_id IS NULL AND a.vehicle_previous_owner_id IS NULL AND
		             (a.changes #>> '{person_id,new}' = ($1::bigint)::text OR a.changes #>> '{person_id,old}' = ($1::bigint)::text))))
	)
	SELECT (to_jsonb(entry) - 'vehicle_owner_id' - 'vehicle_previous_owner_id') ||
		CASE WHEN (entry).entity='vehicle' AND prior_owner <> next_owner THEN
			jsonb_build_object('summary', 'Halterwechsel', 'changes', (
				SELECT jsonb_object_agg(k, jsonb_build_object(side, v->side))
				FROM jsonb_each((entry).changes) AS fields(k, v)
				CROSS JOIN LATERAL (SELECT CASE WHEN next_owner=($1::bigint)::text THEN 'new' ELSE 'old' END AS side) projection
			))
		ELSE '{}'::jsonb END FROM events ORDER BY (entry).id`},
}

// personExportTables nennt die Tabellen, die das Paket abdeckt — für den Vollständigkeitstest.
func personExportTables() []string {
	out := make([]string, 0, len(personExportSections))
	for _, s := range personExportSections {
		out = append(out, s.Table)
	}
	return out
}

// PersonDataExport: GET /api/persons/{id}/export.
func (h *Handler) PersonDataExport(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	select {
	case personExportSlot <- struct{}{}:
		defer func() { <-personExportSlot }()
	default:
		w.Header().Set("Retry-After", "30")
		writeError(w, http.StatusTooManyRequests, "another customer export is running")
		return
	}
	ctx := r.Context()
	var first, last string
	if err := h.Pool.QueryRow(ctx, `SELECT first_name, last_name FROM persons WHERE id = $1`, id).Scan(&first, &last); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "person not found")
			return
		}
		serverError(w, r, "query failed", err)
		return
	}
	spool, err := backup.CreateWorkFile("parkrr-person-export-", ".zip")
	if err != nil {
		personExportError(w, r, err)
		return
	}
	// Unix drops the directory entry immediately. Other platforms remove it
	// after Close, with startup cleanup as a fallback after interruption.
	unlinked := os.Remove(spool.Name()) == nil
	defer func() {
		_ = spool.Close()
		if !unlinked {
			if err := os.Remove(spool.Name()); err != nil && !errors.Is(err, os.ErrNotExist) {
				slog.Error("remove customer export", "err", err)
			}
		}
	}()
	now := h.now()
	count, err := h.buildPersonArchive(r, spool, id, strings.TrimSpace(first+" "+last), now, personExportByteLimit)
	if err != nil {
		personExportError(w, r, err)
		return
	}
	size, err := spool.Seek(0, io.SeekCurrent)
	if err == nil {
		_, err = spool.Seek(0, io.SeekStart)
	}
	if err != nil {
		personExportError(w, r, err)
		return
	}
	h.audit(r, "export", "person", id, "Datenauskunft nach Art. 15 DSGVO erstellt ("+strconv.Itoa(count)+" Dateien)")
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(5 * time.Minute))
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="Datenauskunft-`+strconv.FormatInt(id, 10)+`-`+now.Format("2006-01-02")+`.zip"`)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if _, err := io.Copy(w, spool); err != nil {
		slog.Warn("write person export", "err", err)
	}
}

func personExportError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errPersonExportLimit) || errors.Is(err, syscall.ENOSPC) {
		writeError(w, http.StatusInsufficientStorage, "customer export exceeds available temporary storage or archive limits")
		return
	}
	serverError(w, r, "customer export failed", err)
}

const personExportByteLimit = 512 << 20
const personExportFileLimit = 16_384

var personExportSlot = make(chan struct{}, 1)
var errPersonExportLimit = errors.New("customer export exceeds archive limit")

type exportBudgetWriter struct {
	writer    io.Writer
	remaining int64
}

func (b *exportBudgetWriter) Write(data []byte) (int, error) {
	if int64(len(data)) > b.remaining {
		return 0, errPersonExportLimit
	}
	n, err := b.writer.Write(data)
	b.remaining -= int64(n)
	return n, err
}

func (h *Handler) buildPersonArchive(r *http.Request, dst io.Writer, id int64, name string, now time.Time, limit int64) (int, error) {
	ctx := r.Context()
	archive := zip.NewWriter(&exportBudgetWriter{writer: dst, remaining: limit})
	var order []string
	// Bound both the staged ZIP and the uncompressed work, even for highly
	// compressible records. Only the current row or rendered PDF is held in RAM.
	budget := &exportBudgetWriter{remaining: limit}
	entry := func(name string) (io.Writer, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(order) >= personExportFileLimit {
			return nil, errPersonExportLimit
		}
		method := zip.Deflate
		if strings.Contains(name, "/") {
			// Photos, PDFs and uploaded documents already have their own encoding.
			method = zip.Store
		}
		w, err := archive.CreateHeader(&zip.FileHeader{Name: name, Method: method, Modified: now})
		if err != nil {
			return nil, err
		}
		order = append(order, name)
		budget.writer = w
		return budget, nil
	}
	add := func(name string, data []byte) error {
		w, err := entry(name)
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	}
	counts := make(map[string]int, len(personExportSections))
	for _, section := range personExportSections {
		w, err := entry(section.File)
		if err != nil {
			return 0, err
		}
		n, err := h.writeExportSection(ctx, w, section.SQL, id)
		if err != nil {
			return 0, fmt.Errorf("export %s: %w", section.Table, err)
		}
		counts[section.File] = n
	}
	if err := h.exportBinaries(r, id, add); err != nil {
		return 0, err
	}
	seller := ""
	if settings, err := h.loadBillingSettings(ctx); err == nil {
		seller = trim(settings.SellerName)
	}
	if err := add("LIESMICH.txt", []byte(personExportReadme(name, seller, now, counts))); err != nil {
		return 0, err
	}
	manifest, err := json.MarshalIndent(map[string]any{"person_id": id, "erstellt": now.Format(time.RFC3339), "tabellen": personExportTables(), "dateien": order}, "", "  ")
	if err != nil {
		return 0, err
	}
	if err := add("manifest.json", manifest); err != nil {
		return 0, err
	}
	return len(order), archive.Close()
}

func (h *Handler) writeExportSection(ctx context.Context, w io.Writer, query string, id int64) (int, error) {
	rows, err := h.Pool.Query(ctx, query, id)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	if _, err := io.WriteString(w, "["); err != nil {
		return 0, err
	}
	count := 0
	for rows.Next() {
		var row []byte
		if err := rows.Scan(&row); err != nil {
			return 0, err
		}
		if count > 0 {
			if _, err := io.WriteString(w, ",\n"); err != nil {
				return 0, err
			}
		}
		if _, err := w.Write(row); err != nil {
			return 0, err
		}
		count++
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	_, err = io.WriteString(w, "]")
	return count, err
}

// exportBinaries legt Rechnungs- und Übergabe-PDFs, Fotos und Anhänge ins Paket.
func (h *Handler) exportBinaries(r *http.Request, personID int64, add func(string, []byte) error) error {
	ctx := r.Context()
	safe := func(s string) string {
		s = strings.Map(func(c rune) rune {
			if c == '/' || c == '\\' || c == ':' || c < 32 {
				return '_'
			}
			return c
		}, path.Base(s))
		if s == "." || s == "" {
			s = "datei"
		}
		return s
	}
	invoices, err := h.Pool.Query(ctx, invoiceWithItemsSQL+` WHERE i.person_id=$1 ORDER BY i.id`, personID)
	if err != nil {
		return err
	}
	defer invoices.Close()
	for invoices.Next() {
		iv, err := scanInvoice(invoices)
		if err != nil {
			return err
		}
		pdf, err := invoicePDFBytes(iv)
		if err != nil {
			return err
		}
		if err := add("rechnungen/"+safe(iv.Number)+".pdf", pdf); err != nil {
			return err
		}
	}
	if err := invoices.Err(); err != nil {
		return err
	}
	var handoverIDs []int64
	if err := h.Pool.QueryRow(ctx, `SELECT COALESCE(array_agg(id ORDER BY id), '{}') FROM (SELECT id FROM `+recordedHandovers+` ho WHERE person_id=$1 ORDER BY id LIMIT $2) bounded`, personID, personExportFileLimit+1).Scan(&handoverIDs); err != nil {
		return err
	}
	if len(handoverIDs) > personExportFileLimit {
		return errPersonExportLimit
	}
	for _, hid := range handoverIDs {
		req := httptest.NewRequest(http.MethodGet, "/api/handovers/"+strconv.FormatInt(hid, 10)+"/pdf", nil).WithContext(ctx)
		req.SetPathValue("id", strconv.FormatInt(hid, 10))
		rec := httptest.NewRecorder()
		h.writeHandoverPDF(rec, req, personID)
		if rec.Code != http.StatusOK {
			return fmt.Errorf("handover %d: status %d", hid, rec.Code)
		}
		if err := add("uebergaben/Uebergabeprotokoll-"+strconv.FormatInt(hid, 10)+".pdf", rec.Body.Bytes()); err != nil {
			return err
		}
	}
	rows, err := h.Pool.Query(ctx, `SELECT id, content_type, data FROM `+recordedPhotos+` ph WHERE owner_person_id=$1 ORDER BY id`, personID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var pid int64
		var ct string
		var data []byte
		if err := rows.Scan(&pid, &ct, &data); err != nil {
			rows.Close()
			return err
		}
		ext := ".jpg"
		if ct == "image/png" {
			ext = ".png"
		}
		if err := add("fotos/foto-"+strconv.FormatInt(pid, 10)+ext, data); err != nil {
			return err
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = h.Pool.Query(ctx, `SELECT id, filename, data FROM `+recordedAttachments+` a WHERE `+attachmentBelongsToPerson+` ORDER BY id`, personID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var aid int64
		var name string
		var data []byte
		if err := rows.Scan(&aid, &name, &data); err != nil {
			return err
		}
		if err := add("anhaenge/"+strconv.FormatInt(aid, 10)+"-"+safe(name), data); err != nil {
			return err
		}
	}
	return rows.Err()
}

func personExportReadme(name, seller string, at time.Time, counts map[string]int) string {
	var b strings.Builder
	b.WriteString("Auskunft nach Art. 15 DSGVO\n")
	b.WriteString("===========================\n\n")
	if name != "" {
		b.WriteString("Betroffene Person: " + name + "\n")
	}
	if seller != "" {
		b.WriteString("Verantwortlich:    " + seller + "\n")
	}
	b.WriteString("Erstellt am:       " + at.Format("02.01.2006 15:04") + "\n\n")
	b.WriteString("Das Paket enthält die Daten, die Parkrr dieser Person eindeutig zuordnen kann.\n")
	b.WriteString("Die JSON-Dateien geben die Datensätze vollständig wieder, ohne interne Schlüssel\n")
	b.WriteString("und ohne Zugangsgeheimnisse. Rechnungen und Übergabeprotokolle liegen als PDF bei,\n")
	b.WriteString("Fotos und Anhänge als Originaldateien. Ältere Mail- und Fahrzeughistorie,\n")
	b.WriteString("Übergabeprotokolle und Fahrzeuganhänge ohne belegte Zuordnung erfordern eine gesonderte Prüfung.\n\n")
	b.WriteString("Zweck der Verarbeitung: Einstellung von Fahrzeugen, Abrechnung und Aufbewahrung\n")
	b.WriteString("der Belege. Rechnungen werden sieben Jahre aufbewahrt (§ 132 BAO).\n\n")
	b.WriteString("Inhalt (Datei: Einträge)\n")
	names := make([]string, 0, len(counts))
	for k := range counts {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		fmt.Fprintf(&b, "  %-28s %d\n", k, counts[k])
	}
	return b.String()
}
