-- Whose batch it was: what it wrote is only told to that user, not to whoever knows its name.
-- NULL once the user is deleted (and for rows from before this column): nobody is told then.
ALTER TABLE hall_spot_batches ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS hall_spot_batches_user_idx ON hall_spot_batches (user_id);
