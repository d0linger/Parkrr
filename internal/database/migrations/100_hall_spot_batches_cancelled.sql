-- A client that got no answer to a named spot batch has it settled: the batch was carried
-- out, or it is cancelled here and refused should it still arrive.
ALTER TABLE hall_spot_batches ADD COLUMN IF NOT EXISTS cancelled BOOLEAN NOT NULL DEFAULT false;
