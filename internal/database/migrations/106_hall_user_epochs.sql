-- A cancellation refuses what its own user named before, not what others have prepared in the
-- hall: it raises that user's epoch there, and the hall's own only where one is needed for
-- everybody (the clean-up of old results, a restore). The higher of the two counts.
CREATE TABLE IF NOT EXISTS hall_user_epochs (
    hall_id BIGINT NOT NULL REFERENCES halls(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    epoch   BIGINT NOT NULL,
    PRIMARY KEY (hall_id, user_id)
);
CREATE INDEX IF NOT EXISTS hall_user_epochs_user_idx ON hall_user_epochs (user_id);
COMMENT ON TABLE hall_user_epochs IS 'Raised when a user cancels a named spot batch in a hall: names of theirs with an older epoch are refused.';
