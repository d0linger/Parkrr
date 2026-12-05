-- Earlier erasures left the original prospect's contact details in the waitlist.
-- Only an existing link proves ownership. Shared addresses and the historical
-- rows detached by ON DELETE SET NULL must never be used to infer a customer.
DELETE FROM waitlist w USING persons p
WHERE w.person_id = p.id AND p.anonymized;
