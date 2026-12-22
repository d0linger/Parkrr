-- What a named spot batch ("Neu anordnen" and its undo) wrote, by the name the client gave
-- it. A client whose request got no answer asks here whether it was carried out, and a
-- repeated request is answered from here instead of being carried out twice. Ids and
-- versions only; rows past a week are deleted with the hall's next batch.
CREATE TABLE IF NOT EXISTS hall_spot_batches (
    hall_id    BIGINT      NOT NULL REFERENCES halls(id) ON DELETE CASCADE,
    op         TEXT        NOT NULL,
    versions   JSONB       NOT NULL,
    placed     JSONB       NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (hall_id, op)
);
