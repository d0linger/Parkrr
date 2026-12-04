ALTER TABLE deposits
    ADD COLUMN idempotency_actor bigint,
    ADD COLUMN idempotency_key text,
    ADD COLUMN request_fingerprint text;

CREATE UNIQUE INDEX deposits_actor_idempotency
    ON deposits (COALESCE(idempotency_actor, 0), idempotency_key)
    WHERE idempotency_key IS NOT NULL;
