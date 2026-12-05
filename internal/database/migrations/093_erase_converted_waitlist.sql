-- Conversion creates the customer and updates the waitlist row in one transaction
-- using now() for both timestamps. Later edits under the old handler could replace
-- the applicant without clearing that link, even if staff marked it converted again.
ALTER TABLE waitlist ADD COLUMN ownership_review_required boolean NOT NULL DEFAULT false;

UPDATE waitlist w SET person_id=NULL, ownership_review_required=true
FROM persons p
WHERE w.person_id=p.id AND (w.status <> 'uebernommen' OR w.updated_at <> p.created_at);

-- Only untouched conversions can be attributed automatically. Unlinked requests
-- stay on their original retention schedule, including prospects sharing an email.
DELETE FROM waitlist w USING persons p
WHERE w.person_id=p.id AND p.anonymized AND w.status='uebernommen' AND NOT w.ownership_review_required;

ALTER TABLE waitlist ADD CONSTRAINT waitlist_converted_owner
    CHECK (person_id IS NULL OR (status='uebernommen' AND NOT ownership_review_required));
