package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// One lock order for every write that touches a spot and a vehicle: the hall,
// then the spot, then the vehicle. An assignment or a spot batch
// holds the hall and the spot when it asks for the vehicle; a pause that gives up
// or takes back a spot must therefore not hold the vehicle while it waits for
// the spot, or the two wait for each other.

// holdSpotForAssignment begins a transaction holding what an assignment of the
// spot holds before it locks a vehicle: the hall row, then the spot row.
func holdSpotForAssignment(t *testing.T, h *Handler, ctx context.Context, spot int64) pgx.Tx {
	t.Helper()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	if _, err := lockSpotInHalls(ctx, tx, spot, 0); err != nil {
		t.Fatal(err)
	}
	return tx
}

// waitForLockWaiter returns once a backend of this database waits for a lock.
func waitForLockWaiter(t *testing.T, h *Handler, ctx context.Context) {
	t.Helper()
	for {
		var waiting int
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting > 0 {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("the request did not reach a lock")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// pausedOnSpot: a stored vehicle standing on a spot of a new hall, and a second
// stored vehicle that stands nowhere.
func pausedOnSpot(t *testing.T, h *Handler) (spot, vid, other int64) {
	t.Helper()
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Rückkehr", `{"Wm":20}`)
	spot = testSpot(t, h, hall, "R1", `{"x":1,"y":1,"w":2,"h":5,"rot":0}`)
	_, vid = pauseFixture(t, h)
	_, other = pauseFixture(t, h)
	if _, err := h.Pool.Exec(context.Background(), `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, vid); err != nil {
		t.Fatal(err)
	}
	h.Now = func() time.Time { return time.Date(2026, 7, 10, 9, 0, 0, 0, time.UTC) }
	return spot, vid, other
}

func spotOf(t *testing.T, h *Handler, vid int64) *int64 {
	t.Helper()
	var s *int64
	if err := h.Pool.QueryRow(context.Background(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

// relinkAgainstAssignment runs call while another transaction holds the spot as
// an assignment does, and checks that call waits for the spot without holding
// the vehicle: the other transaction can still lock the vehicle. That
// transaction then puts other on the spot and commits; call must see it.
func relinkAgainstAssignment(t *testing.T, h *Handler, spot, vid, other int64, call func(ctx context.Context) *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	assign := holdSpotForAssignment(t, h, ctx, spot)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- call(ctx) }()
	waitForLockWaiter(t, h, ctx)
	if _, err := assign.Exec(ctx, `SELECT id FROM vehicles WHERE id=$1 FOR UPDATE NOWAIT`, vid); err != nil {
		t.Fatalf("the vehicle is held while the spot is awaited (the assignment would deadlock): %v", err)
	}
	if _, err := assign.Exec(ctx, `UPDATE vehicles SET spot_id=$1 WHERE id=$2`, spot, other); err != nil {
		t.Fatal(err)
	}
	if err := assign.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case w := <-done:
		return w
	case <-ctx.Done():
		t.Fatal("the request did not finish")
	}
	return nil
}

func TestPauseReturnLocksSpotBeforeVehicle(t *testing.T) {
	h := testHandler(t)
	spot, vid, other := pausedOnSpot(t, h)
	p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":false}`)
	if p == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	// The assignment puts another vehicle on the return spot first: the return
	// re-checks under its locks and leaves the spot to it.
	w := relinkAgainstAssignment(t, h, spot, vid, other, func(ctx context.Context) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/vehicle-pauses/x/return", strings.NewReader(`{"on":"2026-07-12"}`)).WithContext(ctx)
		r.SetPathValue("id", strconv.FormatInt(p.ID, 10))
		w := httptest.NewRecorder()
		h.ReturnFromPause(w, r)
		return w
	})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"relinked":false`) || !strings.Contains(w.Body.String(), `"relink_refused":"taken"`) {
		t.Fatalf("return after the assignment: %d %s, want 200 without relink, because the spot is taken", w.Code, w.Body.String())
	}
	if s := spotOf(t, h, vid); s != nil {
		t.Fatalf("the returned vehicle stands on %d next to the assigned one", *s)
	}
}

func TestDeletePauseLocksSpotBeforeVehicle(t *testing.T) {
	h := testHandler(t)
	spot, vid, other := pausedOnSpot(t, h)
	p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10","hold_spot":false}`)
	if p == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	w := relinkAgainstAssignment(t, h, spot, vid, other, func(ctx context.Context) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodDelete, "/api/vehicle-pauses/x", nil).WithContext(ctx)
		r.SetPathValue("id", strconv.FormatInt(p.ID, 10))
		w := httptest.NewRecorder()
		h.DeletePause(w, r)
		return w
	})
	if w.Code != http.StatusOK {
		t.Fatalf("delete of the pause: %d %s", w.Code, w.Body.String())
	}
	if s := spotOf(t, h, vid); s != nil {
		t.Fatalf("the vehicle was put back on %d next to the assigned one", *s)
	}
	// Without a competitor the delete puts the vehicle back, as before.
	spot2, vid2, _ := pausedOnSpot(t, h)
	q, code, msg := startPause(t, h, vid2, `{"from":"2026-07-10","hold_spot":false}`)
	if q == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	if c := callJSON(h, h.DeletePause, http.MethodDelete, "/api/vehicle-pauses/x", strconv.FormatInt(q.ID, 10), nil).Code; c != http.StatusOK {
		t.Fatalf("delete: %d", c)
	}
	if s := spotOf(t, h, vid2); s == nil || *s != spot2 {
		t.Fatalf("after the delete the vehicle stands on %v, want %d", s, spot2)
	}
}

func TestStartPauseReleasingSpotLocksSpotBeforeVehicle(t *testing.T) {
	h := testHandler(t)
	spot, vid, _ := pausedOnSpot(t, h)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	assign := holdSpotForAssignment(t, h, ctx, spot)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest(http.MethodPost, "/api/vehicles/x/pause", strings.NewReader(`{"from":"2026-07-10","hold_spot":false}`)).WithContext(ctx)
		r.SetPathValue("id", strconv.FormatInt(vid, 10))
		w := httptest.NewRecorder()
		h.StartPause(w, r)
		done <- w
	}()
	waitForLockWaiter(t, h, ctx)
	if _, err := assign.Exec(ctx, `SELECT id FROM vehicles WHERE id=$1 FOR UPDATE NOWAIT`, vid); err != nil {
		t.Fatalf("the vehicle is held while the spot is awaited: %v", err)
	}
	if err := assign.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case w := <-done:
		if w.Code != http.StatusCreated || !strings.Contains(w.Body.String(), `"prev_spot_id":`+strconv.FormatInt(spot, 10)) {
			t.Fatalf("pause: %d %s", w.Code, w.Body.String())
		}
	case <-ctx.Done():
		t.Fatal("the pause did not finish")
	}
	if s := spotOf(t, h, vid); s != nil {
		t.Fatalf("the released spot is still taken: %d", *s)
	}
}
