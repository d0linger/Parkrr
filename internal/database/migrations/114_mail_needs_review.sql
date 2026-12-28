-- A mail whose delivery is unclear waits for a person: resend it or confirm that it
-- arrived. Until then no further reminder goes out for that invoice, neither by itself nor
-- by hand. So far only the error text said so, and the hourly run did not look at it.
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE;

-- Per invoice the latest reminder that ended this way with none counted since, also
-- when a later one was definitely not sent. The last level repeats, so counting is not enough.
-- One from a restored backup loses its claim time: when and where it went is unknown.
UPDATE mail_outbox SET needs_review = TRUE,
       claimed_at = CASE WHEN last_error NOT LIKE 'Aus einer Sicherung%' THEN claimed_at END
 WHERE id IN (
SELECT max(o.id) FROM mail_outbox o
 WHERE o.kind = 'reminder' AND o.status IN ('failed', 'sent') AND o.recipient <> 'anonymisiert'
   AND (o.last_error LIKE '%Zustellung unklar%' OR o.last_error = 'Zugestellt, aber nicht vollständig verbucht')
   AND NOT EXISTS (SELECT 1 FROM invoice_reminders r WHERE r.invoice_id = o.ref_id
                      AND r.level >= o.level AND r.sent_at >= COALESCE(o.claimed_at, o.created_at))
 GROUP BY o.ref_id);
