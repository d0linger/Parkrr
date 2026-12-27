-- Anonymizing a person left the subject and the server's error text of mails in the queue,
-- and both can name the person. New anonymizations clear them; this catches up on the
-- persons anonymized or deleted before. A mail is always queued for a person, so one
-- without a person belonged to a deleted one. The recipient is already gone, so an error text that holds an
-- address is replaced as a whole.
UPDATE mail_outbox o
   SET subject = 'anonymisiert',
       last_error = CASE WHEN o.last_error LIKE '%@%' THEN 'anonymisiert' ELSE o.last_error END
 WHERE (o.person_id IS NULL
        OR EXISTS (SELECT 1 FROM persons p WHERE p.id = o.person_id AND p.anonymized))
   AND (o.subject <> 'anonymisiert' OR o.last_error LIKE '%@%');
