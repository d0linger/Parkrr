-- A hall keeps its newest 1000 cancellations (maxCancelledBatches); what was carried out stays
-- as long as the hall.
CREATE INDEX IF NOT EXISTS hall_spot_batches_cancelled_idx ON hall_spot_batches (hall_id, created_at DESC) WHERE cancelled;
COMMENT ON TABLE hall_spot_batches IS 'Named spot batches. Carried out: kept as long as their hall. Cancelled: the newest 1000 per hall.';
