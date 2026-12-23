-- The name of a batch counts for its user only: someone else who uses the same one meets no key
-- that tells them it exists. The hall and the name still lead the index.
ALTER TABLE hall_spot_batches DROP CONSTRAINT IF EXISTS hall_spot_batches_pkey;
CREATE UNIQUE INDEX IF NOT EXISTS hall_spot_batches_name_idx ON hall_spot_batches (hall_id, op, user_id);
