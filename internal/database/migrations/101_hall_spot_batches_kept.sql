-- Rows are no longer deleted after a week (as 099 says): a request that arrives after that
-- would be carried out although it was cancelled, or a batch carried out be reported as not.
COMMENT ON TABLE hall_spot_batches IS 'Named spot batches carried out or cancelled. Rows stay as long as their hall.';
