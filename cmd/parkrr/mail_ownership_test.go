package main

import (
	"context"
	"errors"
	"strconv"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/config"
	"github.com/preining/parkrr/internal/mail"
)

func TestMailLoggerRecordsCustomerIdentityAfterCancellation(t *testing.T) {
	pool := bootstrapTestPool(t)
	var owner int64
	if err := pool.QueryRow(t.Context(), `INSERT INTO persons(first_name,last_name) VALUES('Mail','Fixture') RETURNING id`).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	subject := "mail-owner-fixture-" + strconv.FormatInt(owner, 10)
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM mail_log WHERE subject=$1`, subject)
		_, _ = pool.Exec(context.Background(), `DELETE FROM persons WHERE id=$1`, owner)
	})
	// No SMTP host: the sender fails locally. Failed attempts must still carry
	// the originating customer when the request context has already ended.
	logPoolConfig := pool.Config()
	logPoolConfig.MaxConns = 1
	logPoolConfig.MinConns = 0
	logPool, err := pgxpool.NewWithConfig(t.Context(), logPoolConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer logPool.Close()
	sender := newMailer(logPool, &config.Config{})
	held, err := logPool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Release()
	ctx, cancel := context.WithCancel(mail.ForPerson(t.Context(), owner))
	cancel()
	buffered, flush := mail.BufferLog(ctx)
	if err := sender.Send(buffered, []string{"fixture@example.invalid"}, subject, "fixture"); !errors.Is(err, mail.ErrDisabled) {
		t.Fatalf("send: %v", err)
	}
	held.Release()
	flush()
	var customer *int64
	if err := pool.QueryRow(t.Context(), `SELECT person_id FROM mail_log WHERE subject=$1`, subject).Scan(&customer); err != nil || customer == nil || *customer != owner {
		t.Fatalf("log owner %v, error %v", customer, err)
	}
	// A system/multi-recipient attempt in the same mailbox belongs to the operator log.
	if err := sender.Send(ctx, []string{"fixture@example.invalid", "operator@example.invalid"}, subject, "fixture"); !errors.Is(err, mail.ErrDisabled) {
		t.Fatal(err)
	}
	if err := pool.QueryRow(t.Context(), `SELECT person_id FROM mail_log WHERE subject=$1 ORDER BY id DESC LIMIT 1`, subject).Scan(&customer); err != nil || customer != nil {
		t.Fatalf("multi-recipient log owner %v, error %v", customer, err)
	}
}
