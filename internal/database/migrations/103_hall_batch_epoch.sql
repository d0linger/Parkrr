-- Cancelling a named batch keeps no row any more (as 100 to 102 say): it raises the hall's
-- batch_epoch. Every plan carries it and every named batch sends it back, so one sent before
-- a cancellation is refused, however late it arrives.
ALTER TABLE halls ADD COLUMN IF NOT EXISTS batch_epoch BIGINT NOT NULL DEFAULT 0;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'hall_spot_batches' AND column_name = 'cancelled') THEN
        UPDATE halls SET batch_epoch = batch_epoch + 1 WHERE id IN (SELECT hall_id FROM hall_spot_batches WHERE cancelled);
        DELETE FROM hall_spot_batches WHERE cancelled;
    END IF;
END $$;
DROP INDEX IF EXISTS hall_spot_batches_cancelled_idx;
ALTER TABLE hall_spot_batches DROP COLUMN IF EXISTS cancelled;
COMMENT ON TABLE hall_spot_batches IS 'What named spot batches wrote. Rows stay as long as their hall.';
