package handlers

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestOutboxEnqueueSerializesWithErasure(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	pid := createIntegrationPerson(t, h)
	purgePersonByID(t, h, pid)
	row := outboxRow{Kind: "invoice", PersonID: &pid, Recipient: "erased@example.invalid",
		Body: "Prepared before erasure", AttName: "invoice.pdf", Att: []byte("fixture PDF")}

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `UPDATE persons SET anonymized=true WHERE id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		_, err := enqueueMail(ctx, h.Pool, row)
		done <- err
	}()
	waitLocked(t, ctx, h, "%INSERT INTO mail_outbox%", func() bool {
		select {
		case <-finished:
			return true
		default:
			return false
		}
	})
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, errMailNoAddress) {
		t.Fatalf("enqueue after erasure returned %v", err)
	}
	var retained bool
	if err := h.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM mail_outbox WHERE person_id=$1)`, pid).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if retained {
		t.Fatal("prepared mail persisted after erasure")
	}
}

func TestOutboxRetryCannotRestoreErasedInvoiceAttachment(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	pid, iv := mailInvoiceFixture(t, h, "retry@example.invalid")
	id, err := enqueueMail(ctx, h.Pool, outboxRow{Kind: "invoice", RefID: &iv.ID,
		PersonID: &pid, Recipient: "retry@example.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMailRows(t, h, id)
	if _, err := h.Pool.Exec(ctx, `UPDATE mail_outbox SET status='failed' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if err := anonymizeUnlinkedTraces(ctx, tx, pid); err != nil {
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() { done <- retryOutboxRequest(h, id).Code }()
	waitLocked(t, ctx, h, "UPDATE mail_outbox SET status='queued'%", func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	})
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if code := <-done; code != http.StatusConflict {
		t.Fatalf("retry after erasure returned %d", code)
	}
	if state, _, att, _ := outboxStatus(t, h, id); state != "failed" || att {
		t.Fatalf("after retry: state=%s attachment=%t", state, att)
	}
}

func TestOutboxWriteContextPreservesRunWindow(t *testing.T) {
	run, stop := context.WithTimeout(t.Context(), 2*time.Minute)
	defer stop()
	write, cancel := outboxWriteContext(run)
	defer cancel()
	runEnd, _ := run.Deadline()
	writeEnd, ok := write.Deadline()
	if !ok || writeEnd.Before(runEnd.Add(-time.Second)) || writeEnd.After(runEnd.Add(time.Second)) {
		t.Fatalf("write deadline %v, run deadline %v", writeEnd, runEnd)
	}
	stop()
	if write.Err() != nil {
		t.Fatalf("stopping delivery also stopped bookkeeping: %v", write.Err())
	}
}

func TestOutboxBookkeepingWaitsPastRequestStatementTimeout(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	pid := createIntegrationPerson(t, h)
	row := outboxRow{Kind: "invoice", PersonID: &pid, Recipient: "fixture@example.invalid", Att: []byte("fixture")}
	id, err := enqueueMail(ctx, h.Pool, row)
	if err != nil {
		t.Fatal(err)
	}
	cleanupMailRows(t, h, id)
	if _, err := h.Pool.Exec(ctx, `UPDATE mail_outbox SET status='sending', attempts=1 WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `SELECT id FROM mail_outbox WHERE id=$1 FOR UPDATE`, id); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { defer close(done); h.requeueSoon(ctx, id, "fixture retry") }()
	waitLocked(t, ctx, h, "UPDATE mail_outbox SET status='queued'%", func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	})
	select {
	case <-done:
		t.Fatal("bookkeeping stopped before the row became available")
	case <-time.After(11 * time.Second):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if state, attempts, att, _ := outboxStatus(t, h, id); state != "queued" || attempts != 0 || !att {
		t.Fatalf("requeued row: state=%s attempts=%d attachment=%t", state, attempts, att)
	}
	h.finishOutbox(ctx, id, "sent", "stale completion")
	if state, _, att, _ := outboxStatus(t, h, id); state != "queued" || !att {
		t.Fatal("late completion overwrote the current queue state")
	}
}

func TestOutboxLeavesUnstartedDeliveryQueued(t *testing.T) {
	h := testHandler(t)
	_, iv := mailInvoiceFixture(t, h, "fixture@example.invalid")
	sender := &blockingInvoiceSender{started: make(chan struct{}), release: make(chan struct{})}
	h.Mail = sender
	var ids []int64
	for range 2 {
		_, id, err := h.queueInvoiceMail(t.Context(), iv.ID)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	cleanupMailRows(t, h, ids...)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	done := make(chan int, 1)
	go func() { done <- h.ProcessOutbox(ctx) }()
	select {
	case <-sender.started:
	case <-ctx.Done():
		t.Fatal("sender never started")
	}
	cancel()
	if n := <-done; n != 1 {
		t.Fatalf("interrupted worker processed %d deliveries", n)
	}
	if state, attempts, att, _ := outboxStatus(t, h, ids[0]); state != "queued" || attempts != 1 || !att {
		t.Fatalf("interrupted message state=%s attempts=%d attachment=%t", state, attempts, att)
	}
	if state, attempts, att, _ := outboxStatus(t, h, ids[1]); state != "queued" || attempts != 0 || !att {
		t.Fatalf("unstarted message state=%s attempts=%d attachment=%t", state, attempts, att)
	}
	next := &attachSender{}
	h.Mail = next
	h.ProcessOutbox(t.Context())
	if len(next.sent) != 1 {
		t.Fatalf("restart sent %d messages", len(next.sent))
	}
}

func TestReminderLookupTimeoutPreservesQueuedAttachment(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	pid, iv := mailInvoiceFixture(t, h, "reminder@example.invalid")
	row := outboxRow{Kind: "reminder", RefID: &iv.ID, PersonID: &pid, Level: 1, Recipient: "reminder@example.invalid", AttName: "fixture.pdf", Att: []byte("fixture")}
	id, err := enqueueMail(ctx, h.Pool, row)
	if err != nil {
		t.Fatal(err)
	}
	cleanupMailRows(t, h, id)
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `LOCK TABLE invoice_reminders IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	sender := &attachSender{}
	h.Mail = sender
	timed, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		h.ProcessOutbox(timed)
	}()
	waitLocked(t, ctx, h, "%invoice_reminders%", func() bool {
		select {
		case <-finished:
			return true
		default:
			return false
		}
	})
	cancel()
	<-finished
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if state, attempts, att, _ := outboxStatus(t, h, id); state != "queued" || attempts != 1 || !att || sender.calls != 0 {
		t.Fatalf("lookup timeout state=%s attempts=%d attachment=%t sends=%d", state, attempts, att, sender.calls)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE mail_outbox SET next_attempt_at=now() WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	h.ProcessOutbox(ctx)
	if state, _, att, _ := outboxStatus(t, h, id); state != "sent" || att || sender.calls != 1 {
		t.Fatalf("recovery state=%s attachment=%t sends=%d", state, att, sender.calls)
	}
}
