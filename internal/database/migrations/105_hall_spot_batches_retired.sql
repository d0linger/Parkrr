-- Rows no longer stay as long as their hall (as 099 to 103 say): a result goes after 90 days,
-- once the hall's batch_epoch is above the one in its name (RetireSpotBatches). A repeat is
-- refused then instead of being carried out again.
COMMENT ON TABLE hall_spot_batches IS 'What named spot batches wrote. Kept for 90 days, and until batch_epoch of the hall refuses their names.';
