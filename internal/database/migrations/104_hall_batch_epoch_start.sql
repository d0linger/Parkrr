-- A hall starts at the time it is made (microseconds, as a cancellation counts), not at 0. After
-- an older backup was restored, a new hall can get the id one had before; a page still open from
-- then may settle a request of that one. Its name is older than the new hall, so it raises
-- nothing here and stops nobody.
ALTER TABLE halls ALTER COLUMN batch_epoch SET DEFAULT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
