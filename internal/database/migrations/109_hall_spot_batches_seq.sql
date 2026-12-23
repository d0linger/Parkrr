-- Whether the result of a batch may have been removed is told by number, not by time: no clock can
-- turn that around. Results are numbered as they are stored (under the lock of their hall, so in
-- order there), and the hall keeps the highest number the clean-up removed. A client says the
-- number it had heard when it sent its batch: that batch, if carried out, has a higher one.
ALTER TABLE hall_spot_batches ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY;
CREATE INDEX IF NOT EXISTS hall_spot_batches_seq_idx ON hall_spot_batches (hall_id, seq);
ALTER TABLE halls ADD COLUMN IF NOT EXISTS batches_removed BIGINT NOT NULL DEFAULT 0;
