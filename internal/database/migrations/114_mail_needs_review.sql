-- A mail whose delivery is unclear waits for a person: resend it or confirm that it
-- arrived. Until then no further reminder goes out for that invoice, neither by itself nor
-- by hand. So far only the error text said so, and the hourly run did not look at it.
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE;

-- The latest reminder of an invoice that ended this way and was never counted.
UPDATE mail_outbox o SET needs_review = TRUE
 WHERE o.id IN (SELECT max(id) FROM mail_outbox WHERE kind = 'reminder' GROUP BY ref_id)
   AND o.status IN ('failed', 'sent') AND o.recipient <> 'anonymisiert'
   AND (o.last_error LIKE '%Zustellung unklar%' OR o.last_error = 'Zugestellt, aber nicht vollständig verbucht')
   AND o.level > (SELECT count(*) FROM invoice_reminders r WHERE r.invoice_id = o.ref_id);
