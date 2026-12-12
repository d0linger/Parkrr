-- Erasure ledger (DSGVO Art. 17) that survives a restore. Every Parkrr backup
-- excludes parkrr_control, so restoring a snapshot from before an anonymisation or
-- deletion no longer brings the person back: after the restore the application
-- anonymises every listed person again. Only ids are kept, no personal data.
CREATE TABLE IF NOT EXISTS parkrr_control.erasures (
    person_id BIGINT PRIMARY KEY,
    erased_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
