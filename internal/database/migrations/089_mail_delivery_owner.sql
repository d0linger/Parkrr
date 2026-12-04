-- Historical messages and operator alerts have no proven customer. Leave their
-- owner NULL: a shared, reused or proposed email address is not an identity.
ALTER TABLE mail_log ADD COLUMN person_id BIGINT REFERENCES persons(id) ON DELETE SET NULL;
CREATE INDEX idx_mail_log_person ON mail_log(person_id, sent_at, id) WHERE person_id IS NOT NULL;
