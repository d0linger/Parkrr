package handlers

import (
	"context"
	"encoding/hex"
	"fmt"
	"log/slog"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Restoring an earlier snapshot rolls every table back, including the revocation
// state of the capability links Parkrr hands out: customer portal links
// (self_service_tokens) and staff calendar feeds (calendar_feeds). A link revoked
// after the snapshot would work again until it expires. Sessions are simply purged
// after a restore; these links cannot be without cutting off every customer.
// Instead the links usable right BEFORE the restore are captured and reapplied
// afterwards: a restored link stays usable only if it was usable before.

// LiveLinks is the set of capability links usable immediately before a restore.
// The zero value means "unknown" and makes ReapplyLiveLinks revoke every link.
type LiveLinks struct {
	portal []string
	feeds  [][]byte
}

// CaptureLiveLinks reads the currently usable links. Any failure (an empty or
// foreign database) leaves the set empty, so every restored link is revoked
// afterwards — fail closed.
//
// "Usable" is resolvePortalPerson's full test, including the person: a link of an
// anonymized person does not resolve even while unrevoked (older data), and a
// backup from before the anonymization must not bring it back to life.
func CaptureLiveLinks(ctx context.Context, q dbQuerier) LiveLinks {
	portal, err := collectLinks[string](ctx, q,
		`SELECT token_hash FROM self_service_tokens
		  WHERE NOT revoked AND expires_at > now()
		    AND person_id IN (SELECT id FROM persons WHERE NOT anonymized)`)
	if err != nil {
		slog.Warn("restore: current portal links unreadable, all restored links will be revoked", "err", err)
		return LiveLinks{}
	}
	feeds, err := collectLinks[[]byte](ctx, q, `SELECT token_hash FROM calendar_feeds`)
	if err != nil {
		slog.Warn("restore: current calendar feeds unreadable, all restored links will be revoked", "err", err)
		return LiveLinks{}
	}
	return LiveLinks{portal: portal, feeds: feeds}
}

// reTokenHash is the shape of hashPortalToken's output; anything else is not
// embedded as a literal (and so counts as not live — fail closed).
var reTokenHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

// RestoreEpilogue renders the set as SQL for the restore transaction itself
// (backup.RestoreFileThen): restored links outside the set are revoked or removed
// BEFORE the restore commits. Pruning afterwards left a gap — a crash or a failed
// migration between commit and pruning kept revoked links usable, and a retry would
// then capture them as live. Tables an older archive lacks are skipped (PL/pgSQL
// plans a statement only when it runs). pg_restore empties the search_path, hence
// the qualified names.
func (l LiveLinks) RestoreEpilogue() string {
	portal := make([]string, 0, len(l.portal))
	for _, h := range l.portal {
		if reTokenHash.MatchString(h) {
			portal = append(portal, "'"+h+"'")
		}
	}
	feeds := make([]string, 0, len(l.feeds))
	for _, f := range l.feeds {
		feeds = append(feeds, "decode('"+hex.EncodeToString(f)+"', 'hex')")
	}
	return `DO $parkrr_links$
BEGIN
    IF to_regclass('public.self_service_tokens') IS NOT NULL THEN
        UPDATE public.self_service_tokens SET revoked = TRUE
         WHERE NOT revoked AND token_hash <> ALL (ARRAY[` + strings.Join(portal, ", ") + `]::text[]);
    END IF;
    IF to_regclass('public.calendar_feeds') IS NOT NULL THEN
        DELETE FROM public.calendar_feeds
         WHERE token_hash <> ALL (ARRAY[` + strings.Join(feeds, ", ") + `]::bytea[]);
    END IF;
END
$parkrr_links$;`
}

func collectLinks[T any](ctx context.Context, q dbQuerier, sql string) ([]T, error) {
	rows, err := q.Query(ctx, sql)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[T])
}

// ReapplyLiveLinks revokes every portal link and removes every calendar feed that
// was not usable before the restore. RestoreEpilogue already did this inside the
// restore; this second pass after Migrate is the safety net (a no-op normally) and
// the only pass for a recovered restore, where the set is unknown.
func (h *Handler) ReapplyLiveLinks(ctx context.Context, live LiveLinks) error {
	portal, feeds := live.portal, live.feeds
	if portal == nil {
		portal = []string{}
	}
	if feeds == nil {
		feeds = [][]byte{}
	}
	revoked, err := h.Pool.Exec(ctx,
		`UPDATE self_service_tokens SET revoked = TRUE WHERE NOT revoked AND token_hash <> ALL($1::text[])`, portal)
	if err != nil {
		return fmt.Errorf("revoke restored portal links: %w", err)
	}
	removed, err := h.Pool.Exec(ctx, `DELETE FROM calendar_feeds WHERE token_hash <> ALL($1::bytea[])`, feeds)
	if err != nil {
		return fmt.Errorf("remove restored calendar feeds: %w", err)
	}
	if revoked.RowsAffected() > 0 || removed.RowsAffected() > 0 {
		h.AuditSystem(ctx, "revoke", "portal-link", 0,
			fmt.Sprintf("Nach dem Restore: %d Portal-Link(s) widerrufen, %d Kalender-Abo(s) entfernt, die vor dem Restore nicht mehr galten",
				revoked.RowsAffected(), removed.RowsAffected()),
			auditSnapshot(map[string]any{"portal_links": revoked.RowsAffected(), "calendar_feeds": removed.RowsAffected()}))
	}
	return nil
}

// ErasureReplay is what ReapplyErasures did: the persons anonymised again and the
// legacy records among them whose owner needs a manual review (the same counts a
// manual anonymisation reports).
type ErasureReplay struct {
	Persons           int
	ReviewSignatures  int
	ReviewAttachments int
}

// ReapplyErasures runs after a restore, on the maintenance (owner) pool. Every
// person in the erasure ledger (parkrr_control.erasures, not part of any backup)
// whom the restored data shows as not anonymised is anonymised again, one
// transaction per person, with a system audit entry. A person deleted after the
// snapshot comes back anonymised rather than deleted: the restored invoices may
// reference them.
//
// The ledger keys on persons.id. A restore rewinds the persons sequence with the
// data, so a new person could later receive an erased person's id and be erased
// by a following restore. The sequence is therefore moved past the highest id in
// the ledger first.
func (h *Handler) ReapplyErasures(ctx context.Context) (ErasureReplay, error) {
	var out ErasureReplay
	if _, err := h.Pool.Exec(ctx, `
		SELECT setval(s.seq, m.mx, true)
		  FROM (SELECT pg_get_serial_sequence('public.persons', 'id')::regclass AS seq) s,
		       (SELECT COALESCE(max(person_id), 0) AS mx FROM parkrr_control.erasures) m
		 WHERE s.seq IS NOT NULL AND m.mx > COALESCE(pg_sequence_last_value(s.seq), 0)`); err != nil {
		return out, fmt.Errorf("advance person ids past the erasure ledger: %w", err)
	}
	rows, err := h.Pool.Query(ctx,
		`SELECT e.person_id FROM parkrr_control.erasures e
		   JOIN persons p ON p.id = e.person_id
		  WHERE NOT p.anonymized ORDER BY e.person_id`)
	if err != nil {
		return out, fmt.Errorf("read erasure ledger: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return out, fmt.Errorf("read erasure ledger: %w", err)
	}
	for _, id := range ids {
		var signatures, attachments int
		if err := pgx.BeginFunc(ctx, h.Pool, func(tx pgx.Tx) error {
			var e error
			signatures, attachments, e = anonymizePersonTx(ctx, tx, id)
			return e
		}); err != nil {
			return out, fmt.Errorf("re-apply erasure of person %d: %w", id, err)
		}
		summary := "Löschung nach Wiederherstellung erneut angewendet (DSGVO Art. 17)"
		if signatures+attachments > 0 {
			summary += fmt.Sprintf(". Historische Zuordnung prüfen: %d Unterschriften, %d Anhänge.", signatures, attachments)
		}
		h.AuditSystem(ctx, "anonymize", "person", id, summary,
			auditSnapshot(map[string]any{"anonymized": true, "review_signatures": signatures, "review_attachments": attachments}))
		out.Persons++
		out.ReviewSignatures += signatures
		out.ReviewAttachments += attachments
	}
	return out, nil
}

// HoldRestoredMail stops mail that was still queued in the restored snapshot. It
// may already have been delivered after the backup was taken, so it is marked
// failed with a note instead of being sent a second time; the mail queue's
// "retry" sends it deliberately.
func (h *Handler) HoldRestoredMail(ctx context.Context) (int64, error) {
	ct, err := h.Pool.Exec(ctx,
		`UPDATE mail_outbox
		    SET status = 'failed', needs_review = true,
		        -- Still waiting in the backup: when and where it went after that is unknown.
		        claimed_at = CASE WHEN status = 'sending' THEN claimed_at END,
		        last_error = 'Aus einer Sicherung wiederhergestellt, Zustellung unklar. Bitte prüfen und bei Bedarf erneut senden.'
		  WHERE status IN ('queued', 'sending')`)
	if err != nil {
		return 0, fmt.Errorf("hold restored mail: %w", err)
	}
	return ct.RowsAffected(), nil
}
