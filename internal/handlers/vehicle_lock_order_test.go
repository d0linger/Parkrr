package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/models"
)

// waitBlockedBy waits until some session waits for a lock the backend holds.
func waitBlockedBy(t *testing.T, h *Handler, backend int) {
	t.Helper()
	for range 200 {
		var blocked bool
		if err := h.Pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))`, backend).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("nobody waits for the lock")
}

// Whoever writes several vehicles locks them in id order, as the batches of the plan do:
// while it waits for the first one it holds none of the later ones.
func TestBulkVehicleWritesLockInIDOrder(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	inTx := func(fn func(tx pgx.Tx) error) error { return pgx.BeginFunc(ctx, h.Pool, fn) }
	agreement := func(t *testing.T, pid int64, end any, paid bool) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `INSERT INTO flat_rate_periods (person_id,amount,period,start_date,end_date,paid) VALUES ($1,60,'monthly','2025-10-01',$2,$3)`, pid, end, paid); err != nil {
			t.Fatal(err)
		}
	}
	exec := func(t *testing.T, sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var garageID, hallID, paymentID int64
	inHall := func(t *testing.T, _ int64, ids []int64) {
		garageID, _ = testGarage(t, h)
		hallID = testHall(t, h, garageID, "Reihenfolge", `{}`)
		for i, id := range []int64{ids[1], ids[0]} {
			exec(t, `UPDATE vehicles SET spot_id=$2 WHERE id=$1`, id, testSpot(t, h, hallID, "Platz "+strconv.Itoa(i), `{"x":1,"y":`+strconv.Itoa(1+5*i)+`,"w":5,"h":2}`))
		}
	}
	payment := func(t *testing.T, pid int64, _ []int64) {
		t.Helper()
		if err := h.Pool.QueryRow(ctx, `INSERT INTO payments (person_id, amount, paid_on, method) VALUES ($1,100,'2026-01-15','bar') RETURNING id`, pid).Scan(&paymentID); err != nil {
			t.Fatal(err)
		}
	}
	del := func(hf http.HandlerFunc, id *int64) func(int64, []int64) error {
		return func(int64, []int64) error { callJSONRaw(h, hf, http.MethodDelete, "/", idStr(*id), ""); return nil }
	}
	for _, c := range []struct {
		name, before, after string
		prepare             func(t *testing.T, pid int64, ids []int64)
		run                 func(pid int64, ids []int64) error
	}{
		{name: "icon deleted", before: `planner_symbol='custom:' || (SELECT max(id) FROM planner_icons)`, after: `planner_symbol IS NULL`,
			prepare: func(t *testing.T, _ int64, _ []int64) {
				if _, err := h.Pool.Exec(ctx, `INSERT INTO planner_icons (name, content_type, data) VALUES ('Reihenfolge', 'image/png', 'x')`); err != nil {
					t.Fatal(err)
				}
			},
			run: func(int64, []int64) error {
				var id int64
				if err := h.Pool.QueryRow(ctx, `SELECT max(id) FROM planner_icons`).Scan(&id); err != nil {
					return err
				}
				callJSONRaw(h, h.DeletePlannerIcon, http.MethodDelete, "/", strconv.FormatInt(id, 10), "")
				return nil
			}},
		{name: "person anonymized", before: `archived=true`, after: `label='Anonymisiert'`,
			run: func(pid int64, _ []int64) error {
				return inTx(func(tx pgx.Tx) error { return anonymizeArchivedVehicles(ctx, tx, pid) })
			}},
		{name: "agreement open again", before: `archived=true`, after: `NOT archived`,
			prepare: func(t *testing.T, pid int64, _ []int64) { agreement(t, pid, nil, false) },
			run:     func(pid int64, _ []int64) error { _, err := h.ArchiveSettledExpiredVehicles(ctx, pid); return err }},
		{name: "agreement ended and settled", before: `archived=false`, after: `archived`,
			prepare: func(t *testing.T, pid int64, _ []int64) { agreement(t, pid, "2025-12-31", true) },
			run:     func(pid int64, _ []int64) error { _, err := h.ArchiveSettledExpiredVehicles(ctx, pid); return err }},
		{name: "collected and paid", before: `status='collected', paid=true, end_date='2026-01-31', paid_through='2026-01-31'`, after: `archived`,
			run: func(pid int64, _ []int64) error { h.archiveInvoiceSettledCollected(ctx, pid); return nil }},
		{name: "payment taken back", before: `status='collected', archived=true, paid=false, end_date='2026-01-31'`, after: `NOT archived`,
			run: func(_ int64, ids []int64) error {
				return inTx(func(tx pgx.Tx) error {
					return h.reopenUncoveredVehiclesTx(httptest.NewRequest(http.MethodDelete, "/", nil).WithContext(ctx), tx, ids)
				})
			}},
		{name: "agreement edits its vehicles", before: `updated_at=now()`, after: `label='Neu'`,
			run: func(pid int64, ids []int64) error {
				var cat int64
				if err := h.Pool.QueryRow(ctx, `SELECT category_id FROM vehicles WHERE id=$1`, ids[0]).Scan(&cat); err != nil {
					return err
				}
				return h.saveAgreement(httptest.NewRequest(http.MethodPost, "/", nil).WithContext(ctx), 0, pid,
					models.FlatRatePeriod{Amount: 60, Period: "monthly", StartDate: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}, nil,
					[]editVehicleReq{{ID: ids[1], CategoryID: cat, Label: "Neu"}, {ID: ids[0], CategoryID: cat, Label: "Neu"}})
			}},
		{name: "payment settles", before: `updated_at=now()`, after: `paid`, prepare: payment,
			run: func(_ int64, ids []int64) error {
				return inTx(func(tx pgx.Tx) error {
					_, _, err := h.settlePaymentTx(ctx, tx, paymentID, &paymentRequest{Amount: 100, Allocate: true},
						[]owedItem{{Kind: "vehicle", ID: ids[1], LineTotal: 50}, {Kind: "vehicle", ID: ids[0], LineTotal: 50}})
					return err
				})
			}},
		{name: "credit applied", before: `start_date=CASE label WHEN 'Zweites' THEN date '2025-10-01' ELSE date '2025-12-01' END`, after: `paid_through IS NOT NULL`,
			prepare: func(t *testing.T, pid int64, _ []int64) {
				exec(t, `INSERT INTO payments (person_id, amount, paid_on, method) VALUES ($1,100000,'2026-01-15','bar')`, pid)
			},
			run: func(pid int64, _ []int64) error {
				if rec := callJSONRaw(h, h.ApplyCredit, http.MethodPost, "/", idStr(pid), ""); rec.Code != http.StatusOK {
					return fmt.Errorf("%d %s", rec.Code, rec.Body.String())
				}
				return nil
			}},
		{name: "payment reversed", before: `paid=true`, after: `NOT paid`,
			prepare: func(t *testing.T, pid int64, ids []int64) {
				payment(t, pid, ids)
				for _, id := range []int64{ids[1], ids[0]} {
					exec(t, `INSERT INTO payment_allocations (payment_id, kind, ref_id, amount) VALUES ($1,'vehicle',$2,50)`, paymentID, id)
				}
			},
			run: del(h.DeletePayment, &paymentID)},
		{name: "hall deleted", before: `updated_at=now()`, after: `spot_id IS NULL`, prepare: inHall, run: del(h.DeleteHall, &hallID)},
		{name: "garage deleted", before: `updated_at=now()`, after: `spot_id IS NULL`, prepare: inHall, run: del(h.DeleteGarage, &garageID)},
	} {
		t.Run(c.name, func(t *testing.T) {
			pid, first, cat := seasonFixture(t, h, "")
			ids := []int64{first, 0}
			if err := h.Pool.QueryRow(ctx, `INSERT INTO vehicles (person_id, category_id, label, billing_period, start_date, status) VALUES ($1,$2,'Zweites','monthly','2025-11-01','stored') RETURNING id`, pid, cat).Scan(&ids[1]); err != nil {
				t.Fatal(err)
			}
			if c.prepare != nil {
				c.prepare(t, pid, ids)
			}
			// The later one first: on disk it then lies before the other, which is the order an
			// UPDATE without one of its own takes.
			for _, id := range []int64{ids[1], ids[0]} {
				if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET `+c.before+` WHERE id=$1`, id); err != nil {
					t.Fatal(err)
				}
			}
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			var backend int
			if err := tx.QueryRow(ctx, `SELECT pg_backend_pid() FROM vehicles WHERE id=$1 FOR UPDATE`, ids[0]).Scan(&backend); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- c.run(pid, ids) }()
			waitBlockedBy(t, h, backend)
			if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR UPDATE NOWAIT`, ids[1]); err != nil {
				t.Errorf("waiting for the first vehicle it holds the second: %v", err)
			}
			_ = tx.Rollback(ctx)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			var n int
			if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM vehicles WHERE id=ANY($1) AND `+c.after, ids).Scan(&n); err != nil || n != 2 {
				t.Errorf("written: %d of 2 (%v)", n, err)
			}
		})
	}
}

// The other side of a deadlock may still take vehicles in another order. PostgreSQL rolls the
// batch back then, and it is carried out again. So is a layout save that moves spots.
func TestBatchRepeatedAfterDeadlock(t *testing.T) {
	h := testHandler(t)
	for _, layout := range []bool{false, true} {
		t.Run("layout="+strconv.FormatBool(layout), func(t *testing.T) { batchAfterDeadlock(t, h, layout) })
	}
}

func batchAfterDeadlock(t *testing.T, h *Handler, layout bool) {
	ctx := t.Context()
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Deadlock", `{}`)
	var vehicles, spots [2]int64
	for i := range vehicles {
		_, vehicles[i], _ = seasonFixture(t, h, "")
		w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", strconv.FormatInt(hallID, 10),
			`{"vehicle_id":`+idStr(vehicles[i])+`,"geometry":{"x":`+strconv.Itoa(1+10*i)+`,"y":1,"w":5,"h":2}}`)
		var got struct {
			ID int64 `json:"id"`
		}
		if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("place: %d %s", w.Code, w.Body.String())
		}
		spots[i] = got.ID
	}
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	var backend int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid() FROM vehicles WHERE id=$1 FOR UPDATE`, vehicles[1]).Scan(&backend); err != nil {
		t.Fatal(err)
	}
	// Whoever waits first looks for a deadlock first: let that be the batch.
	if _, err := tx.Exec(ctx, `SET LOCAL deadlock_timeout='20s'`); err != nil {
		t.Fatalf("the test database's role has to be allowed to set deadlock_timeout: %v", err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		body := map[string]any{"spots": []map[string]any{
			{"id": spots[0], "geometry": map[string]any{"x": 2, "y": 5, "w": 5, "h": 2}},
			{"id": spots[1], "geometry": map[string]any{"x": 12, "y": 5, "w": 5, "h": 2}}}}
		if !layout {
			done <- batchPut(t, h, hallID, body)
			return
		}
		body["rev"], body["geometry"] = 0, map[string]any{}
		b, _ := json.Marshal(body)
		done <- callJSONRaw(h, h.UpdateHall, http.MethodPut, "/", idStr(hallID), string(b))
	}()
	waitBlockedBy(t, h, backend)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR UPDATE`, vehicles[0]); err != nil {
		t.Fatalf("the batch was to give way: %v", err)
	}
	_ = tx.Rollback(ctx)
	if rec := <-done; rec.Code != http.StatusOK {
		t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
	}
	var moved int
	if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM spots WHERE id=ANY($1) AND (geometry->>'y')::float8=5`, spots[:]).Scan(&moved); err != nil || moved != 2 {
		t.Errorf("moved: %d of 2 (%v)", moved, err)
	}
}

// Undo puts a vehicle back where it stood, at the size it had. Measured anew since, or with
// another size from its category, it would stand on a spot that does not fit it.
func TestUndoRefusedAfterNewSize(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Undo-Maße", `{}`)
	hall := strconv.FormatInt(hallID, 10)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var removal string // the batch that took the vehicle off its spot
	for i, way := range []struct {
		name string
		put  func(body map[string]any) *httptest.ResponseRecorder
		ok   int
	}{
		{"placement", func(body map[string]any) *httptest.ResponseRecorder {
			b, _ := json.Marshal(body)
			return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", hall, string(b))
		}, http.StatusCreated},
		{"batch", func(body map[string]any) *httptest.ResponseRecorder {
			req := map[string]any{"place": []map[string]any{body}}
			if body["undo_of_spot"] != nil {
				req["undo_of"] = removal
			}
			return batchPut(t, h, hallID, req)
		}, http.StatusOK},
	} {
		t.Run(way.name, func(t *testing.T) {
			_, vid, cat := seasonFixture(t, h, "")
			var spot int64
			entry := func(more map[string]any) map[string]any {
				body := map[string]any{"vehicle_id": vid, "geometry": map[string]any{"x": 1, "y": 1 + 10*i, "w": 5, "h": 2}}
				for k, v := range more {
					body[k] = v
				}
				return body
			}
			undo := func(size map[string]any) *httptest.ResponseRecorder {
				return way.put(entry(map[string]any{"undo_of_spot": spot, "expect_size": size}))
			}
			remove := func() {
				t.Helper()
				if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&spot); err != nil {
					t.Fatal(err)
				}
				removal = spotOp(planEpoch(t, h, hallID), int(spot))
				if rec := batchPut(t, h, hallID, map[string]any{"op": removal, "remove": []map[string]any{{"id": spot, "vehicle_id": vid}}}); rec.Code != http.StatusOK {
					t.Fatalf("remove: %d %s", rec.Code, rec.Body.String())
				}
			}
			allowed := func(what string, rec *httptest.ResponseRecorder) {
				t.Helper()
				if rec.Code != way.ok {
					t.Fatalf("%s: %d %s", what, rec.Code, rec.Body.String())
				}
				remove()
			}
			allowed("placement", way.put(entry(nil)))
			none, own, category := map[string]any{"length_m": nil, "width_m": nil}, map[string]any{"length_m": 5.35, "width_m": 2.1}, map[string]any{"length_m": 7, "width_m": 2.3}
			allowed("no size known", undo(none))
			exec(`UPDATE categories SET default_length_m=7, default_width_m=2.3 WHERE id=$1`, cat)
			wantConflict(t, "size from the category since", undo(none), "resized")
			allowed("size of the category", undo(category))
			if rec := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/", idStr(vid), `{"length_m":5.35,"width_m":2.1}`); rec.Code != http.StatusOK {
				t.Fatalf("dimensions: %d %s", rec.Code, rec.Body.String())
			}
			wantConflict(t, "measured since", undo(category), "resized")
			allowed("its own size", undo(own))
		})
	}
}

// Going "kurz weg" keeps the spot and changes neither its version nor its occupant. A client
// that saw the vehicle there says so, and the spot kept for its return is not taken away.
func TestRemoveRefusedOnceAway(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Kurz weg", `{}`)
	for i, c := range []struct {
		name   string
		remove func(spot, vid int64, present bool) *httptest.ResponseRecorder
	}{
		{"batch", func(spot, vid int64, present bool) *httptest.ResponseRecorder {
			return batchPut(t, h, hallID, map[string]any{"remove": []map[string]any{{"id": spot, "vehicle_id": vid, "expect_away": !present}}})
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, vid, _ := seasonFixture(t, h, "")
			place := func() (spot int64) {
				t.Helper()
				if rec := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID),
					`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":1,"y":`+strconv.Itoa(1+10*i)+`,"w":5,"h":2}}`); rec.Code != http.StatusCreated {
					t.Fatalf("place: %d %s", rec.Code, rec.Body.String())
				}
				if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&spot); err != nil {
					t.Fatal(err)
				}
				return
			}
			pause := func(sql string) {
				t.Helper()
				if ct, err := h.Pool.Exec(t.Context(), sql, vid); err != nil || ct.RowsAffected() != 1 {
					t.Fatalf("%s: %v %v", sql, ct, err)
				}
			}
			if rec := c.remove(place(), vid, true); rec.Code != http.StatusOK {
				t.Fatalf("present: %d %s", rec.Code, rec.Body.String())
			}
			spot := place()
			pause(`INSERT INTO vehicle_pauses (vehicle_id, start_date) VALUES ($1, CURRENT_DATE)`)
			wantConflict(t, "away since", c.remove(spot, vid, true), "away")
			pause(`UPDATE vehicle_pauses SET ended=true, until=CURRENT_DATE WHERE vehicle_id=$1`)
			// Whoever meant to give up the place kept does not take it from under the vehicle.
			wantConflict(t, "back since", c.remove(spot, vid, false), "back")
			if rec := c.remove(spot, vid, true); rec.Code != http.StatusOK {
				t.Fatalf("back again: %d %s", rec.Code, rec.Body.String())
			}
			// Whoever knows it is away may free the spot.
			spot = place()
			pause(`INSERT INTO vehicle_pauses (vehicle_id, start_date) VALUES ($1, CURRENT_DATE)`)
			if rec := c.remove(spot, vid, false); rec.Code != http.StatusOK {
				t.Fatalf("known to be away: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

// The same for a move, alone or with others: the place kept for the return stays where it is
// unless whoever moves it knows that the vehicle is away.
func TestMoveRefusedOnceAway(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Kurz weg", `{}`)
	for i, c := range []struct {
		name string
		move func(spot, vid int64, x int, present bool) *httptest.ResponseRecorder
	}{
		{"single", func(spot, vid int64, x int, present bool) *httptest.ResponseRecorder {
			return callJSONRaw(h, h.MoveSpot, http.MethodPost, "/", idStr(spot),
				fmt.Sprintf(`{"geometry":{"x":%d,"y":1,"w":5,"h":2},"vehicle_id":%d,"expect_away":%t}`, x, vid, !present))
		}},
		{"batch", func(spot, vid int64, x int, present bool) *httptest.ResponseRecorder {
			return batchPut(t, h, hallID, map[string]any{"spots": []map[string]any{{"id": spot, "vehicle_id": vid, "expect_away": !present,
				"geometry": map[string]any{"x": x, "y": 11, "w": 5, "h": 2}}}})
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, vid, _ := seasonFixture(t, h, "")
			if rec := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID),
				`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":1,"y":`+strconv.Itoa(1+10*i)+`,"w":5,"h":2}}`); rec.Code != http.StatusCreated {
				t.Fatalf("place: %d %s", rec.Code, rec.Body.String())
			}
			var spot int64
			if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&spot); err != nil {
				t.Fatal(err)
			}
			stands := func(want float64) {
				t.Helper()
				var x float64
				if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, spot).Scan(&x); err != nil || x != want {
					t.Errorf("x=%v, want %v (%v)", x, want, err)
				}
			}
			if rec := c.move(spot, vid, 2, true); rec.Code != http.StatusOK {
				t.Fatalf("present: %d %s", rec.Code, rec.Body.String())
			}
			stands(2)
			if _, err := h.Pool.Exec(t.Context(), `INSERT INTO vehicle_pauses (vehicle_id, start_date) VALUES ($1, CURRENT_DATE)`, vid); err != nil {
				t.Fatal(err)
			}
			wantConflict(t, "away since", c.move(spot, vid, 3, true), "away")
			stands(2)
			if rec := c.move(spot, vid, 4, false); rec.Code != http.StatusOK {
				t.Fatalf("known to be away: %d %s", rec.Code, rec.Body.String())
			}
			stands(4)
			if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicle_pauses SET ended=true, until=CURRENT_DATE WHERE vehicle_id=$1`, vid); err != nil {
				t.Fatal(err)
			}
			wantConflict(t, "back since", c.move(spot, vid, 6, false), "back")
			stands(4)
			if rec := c.move(spot, vid, 5, true); rec.Code != http.StatusOK {
				t.Fatalf("back again: %d %s", rec.Code, rec.Body.String())
			}
			stands(5)
		})
	}
}

// Putting a vehicle on a spot that exists already checks the vehicle as a placement does, if
// the client believes it stands nowhere: placed by someone else meanwhile, it is not taken off
// the spot it got there.
func TestAssignRefusedOncePlacedElsewhere(t *testing.T) {
	h := testHandler(t)
	_, spots := mkHallWithSpots(t, h, 2)
	_, vid, cat := seasonFixture(t, h, "")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	assign := func(spot int64, more string) *httptest.ResponseRecorder {
		return callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/", idStr(spot), `{"vehicle_id":`+idStr(vid)+more+`}`)
	}
	stands := func(want *int64) {
		t.Helper()
		var on *int64
		if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&on); err != nil || (on == nil) != (want == nil) || (on != nil && *on != *want) {
			t.Errorf("stands on %v, want %v (%v)", on, want, err)
		}
	}
	for i, id := range spots {
		exec(`UPDATE spots SET geometry=jsonb_build_object('x', 1, 'y', $2::int, 'w', 6, 'h', 2.3) WHERE id=$1`, id, 1+10*i)
	}
	const unplaced = `,"expect_empty":true,"expect_unplaced":true`
	exec(`UPDATE categories SET default_length_m=6, default_width_m=2.3 WHERE id=$1`, cat)
	wantConflict(t, "measured since", assign(spots[0], unplaced+`,"expect_size":{"length_m":5,"width_m":2}`), "resized")
	exec(`UPDATE vehicles SET status='collected' WHERE id=$1`, vid)
	wantConflict(t, "collected since", assign(spots[0], unplaced), "not_eligible")
	exec(`UPDATE vehicles SET status='stored' WHERE id=$1`, vid)
	stands(nil)
	if rec := assign(spots[0], unplaced+`,"expect_size":{"length_m":6,"width_m":2.3}`); rec.Code != http.StatusOK {
		t.Fatalf("assign: %d %s", rec.Code, rec.Body.String())
	}
	stands(&spots[0])
	wantConflict(t, "placed since", assign(spots[1], unplaced), "already_placed")
	stands(&spots[0])
	// Without that belief it moves a vehicle that stands elsewhere, as before.
	if rec := assign(spots[1], `,"expect_empty":true`); rec.Code != http.StatusOK {
		t.Fatalf("reassign: %d %s", rec.Code, rec.Body.String())
	}
	stands(&spots[1])
}

// An arrangement and a placement can rest on the vehicles they leave alone: one placed, moved
// or removed since may stand in the way out that was promised.
func TestWriteRefusedOnceTheHallChanged(t *testing.T) {
	h := testHandler(t)
	for _, way := range []string{"batch", "placement"} {
		t.Run(way, func(t *testing.T) {
			hallID, spots := mkHallWithSpots(t, h, 2)
			y := 0
			write := func(seen any) *httptest.ResponseRecorder {
				y += 5
				if way == "batch" {
					return batchPut(t, h, hallID, map[string]any{"spots_seen": seen,
						"spots": []map[string]any{{"id": spots[0], "geometry": map[string]any{"x": 60, "y": y, "w": 2, "h": 2}}}})
				}
				_, vid, _ := seasonFixture(t, h, "")
				body, err := json.Marshal(map[string]any{"vehicle_id": vid, "spots_seen": seen, "geometry": map[string]any{"x": 80, "y": y, "w": 5, "h": 2}})
				if err != nil {
					t.Fatal(err)
				}
				return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID), string(body))
			}
			allowed := func(what string, rec *httptest.ResponseRecorder) {
				t.Helper()
				if rec.Code != http.StatusOK && rec.Code != http.StatusCreated {
					t.Fatalf("%s: %d %s", what, rec.Code, rec.Body.String())
				}
			}
			see := func() (seen []map[string]any) {
				t.Helper()
				rows, err := h.Pool.Query(t.Context(), `SELECT id, updated_at FROM spots WHERE hall_id=$1`, hallID)
				if err != nil {
					t.Fatal(err)
				}
				defer rows.Close()
				for rows.Next() {
					var id int64
					var version time.Time
					if err := rows.Scan(&id, &version); err != nil {
						t.Fatal(err)
					}
					seen = append(seen, map[string]any{"id": id, "version": version})
				}
				return seen
			}
			allowed("as seen", write(see()))
			before := see()
			allowed("someone else moves another one", batchPut(t, h, hallID, map[string]any{"spots": []map[string]any{{"id": spots[1], "geometry": map[string]any{"x": 40, "y": 1, "w": 2, "h": 2}}}}))
			wantConflict(t, "moved since", write(before), "spots_changed")
			wantConflict(t, "one unknown", write(see()[1:]), "spots_changed")
			before = see()
			if rec := callJSONRaw(h, h.DeleteSpot, http.MethodDelete, "/", idStr(spots[1]), ""); rec.Code != http.StatusOK {
				t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
			}
			wantConflict(t, "removed since", write(before), "spots_changed")
			allowed("seen again", write(see()))
			allowed("not said", write(nil))
			if rec := write(append(see(), see()...)); rec.Code != http.StatusBadRequest {
				t.Errorf("named twice: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

// The question before a removal, and the Undo after it, rest on a vehicle that can be placed
// again. Archived or collected since, it would be in neither list afterwards.
func TestRemoveRefusedOnceClosed(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Geschlossen", `{}`)
	y := 0
	for name, remove := range map[string]func(spot, vid int64, placeable bool) *httptest.ResponseRecorder{
		"batch": func(spot, vid int64, placeable bool) *httptest.ResponseRecorder {
			return batchPut(t, h, hallID, map[string]any{"remove": []map[string]any{{"id": spot, "vehicle_id": vid, "expect_placeable": placeable}}})
		},
	} {
		for closed, sql := range map[string]string{
			"":          `UPDATE vehicles SET updated_at=now() WHERE id=$1`,
			"archived":  `UPDATE vehicles SET archived=true WHERE id=$1`,
			"collected": `UPDATE vehicles SET status='collected' WHERE id=$1`,
		} {
			t.Run(name+" "+closed, func(t *testing.T) {
				_, vid, _ := seasonFixture(t, h, "")
				y += 5
				if rec := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID),
					fmt.Sprintf(`{"vehicle_id":%d,"geometry":{"x":1,"y":%d,"w":5,"h":2}}`, vid, y)); rec.Code != http.StatusCreated {
					t.Fatalf("place: %d %s", rec.Code, rec.Body.String())
				}
				var spot int64
				if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&spot); err != nil {
					t.Fatal(err)
				}
				if _, err := h.Pool.Exec(t.Context(), sql, vid); err != nil {
					t.Fatal(err)
				}
				if closed != "" {
					wantConflict(t, closed, remove(spot, vid, true), "not_eligible")
				}
				if rec := remove(spot, vid, closed == ""); rec.Code != http.StatusOK {
					t.Errorf("known: %d %s", rec.Code, rec.Body.String())
				}
			})
		}
	}
}

// The plan's checkbox and the form of the dimensions change what they show, not what someone
// else changed meanwhile beside it.
func TestVehicleEditsFromThePlanKeepOtherChanges(t *testing.T) {
	h := testHandler(t)
	_, vid, cat := seasonFixture(t, h, "")
	put := func(fn http.HandlerFunc, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		rec := callJSONRaw(h, fn, http.MethodPut, "/", idStr(vid), body)
		if rec.Code != want {
			t.Fatalf("%s: %d %s", body, rec.Code, rec.Body.String())
		}
		return rec
	}
	planner := func(power bool, symbol string) {
		t.Helper()
		var p bool
		var s *string
		if err := h.Pool.QueryRow(t.Context(), `SELECT needs_power, planner_symbol FROM vehicles WHERE id=$1`, vid).Scan(&p, &s); err != nil || p != power || (s == nil) != (symbol == "") || (s != nil && *s != symbol) {
			t.Errorf("power %v, symbol %v (%v), want %v %q", p, s, err, power, symbol)
		}
	}
	put(h.UpdateVehiclePlanner, `{"planner_symbol":"PKW"}`, http.StatusNoContent)
	planner(false, "PKW")
	put(h.UpdateVehiclePlanner, `{"needs_power":true}`, http.StatusNoContent)
	planner(true, "PKW")
	put(h.UpdateVehiclePlanner, `{"needs_power":false,"partial":true}`, http.StatusNoContent)
	planner(false, "PKW")
	put(h.UpdateVehiclePlanner, `{"needs_power":true}`, http.StatusNoContent)
	put(h.UpdateVehiclePlanner, `{"planner_symbol":"Motorrad","partial":true}`, http.StatusNoContent)
	planner(true, "Motorrad")
	put(h.UpdateVehiclePlanner, `{"partial":true}`, http.StatusBadRequest)
	put(h.UpdateVehiclePlanner, `{"planner_symbol":null}`, http.StatusNoContent)
	planner(true, "")
	put(h.UpdateVehiclePlanner, `{}`, http.StatusBadRequest)
	put(h.UpdateVehiclePlanner, `{"planner_symbol":7}`, http.StatusBadRequest)

	if _, err := h.Pool.Exec(t.Context(), `UPDATE categories SET default_height_m=2.5 WHERE id=$1`, cat); err != nil {
		t.Fatal(err)
	}
	put(h.SetVehicleDimensions, `{"length_m":5,"width_m":2,"height_m":2.5,"weight_t":1,"expect_dims":{"height_m":2.5}}`, http.StatusOK)
	put(h.SetVehicleDimensions, `{"length_m":5,"width_m":2,"height_m":3,"weight_t":1}`, http.StatusOK)
	wantConflict(t, "height changed since", put(h.SetVehicleDimensions,
		`{"length_m":5,"width_m":2,"height_m":2.5,"weight_t":2,"expect_dims":{"length_m":5,"width_m":2,"height_m":2.5,"weight_t":1}}`, http.StatusConflict), "resized")
	var height, weight float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT height_m, weight_t FROM vehicles WHERE id=$1`, vid).Scan(&height, &weight); err != nil || height != 3 || weight != 1 {
		t.Errorf("height %v, weight %v (%v), want 3 and 1", height, weight, err)
	}
	put(h.SetVehicleDimensions, `{"length_m":5,"width_m":2,"height_m":3,"weight_t":2,"expect_dims":{"length_m":5,"width_m":2,"height_m":3,"weight_t":1}}`, http.StatusOK)
}

// Who stays where they are when the hall is rearranged depends on more than the positions: who
// needs power in a power area, is "kurz weg", kept for or collected. The client names what the
// plan told it (seenSpots in plan-core.js), and none of that changes the version of a spot.
func TestRearrangeRefusedOnceSomeoneMayStay(t *testing.T) {
	h := testHandler(t)
	hallID, spots := mkHallWithSpots(t, h, 3)
	_, vid, _ := seasonFixture(t, h, "")
	_, other, _ := seasonFixture(t, h, "")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE vehicles SET spot_id=$2 WHERE id=$1`, vid, spots[0])
	see := func() (seen []map[string]any) {
		t.Helper()
		rec := callJSONRaw(h, h.GetHallPlan, http.MethodGet, "/", idStr(hallID), "")
		var plan struct {
			Spots []models.Spot `json:"spots"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &plan); err != nil || len(plan.Spots) != len(spots) {
			t.Fatalf("plan: %d %s (%v)", rec.Code, rec.Body.String(), err)
		}
		for _, s := range plan.Spots {
			who := map[string]any{"vehicle_id": 0, "needs_power": s.NeedsPower, "away": s.Away, "held": s.Held, "closed": s.VehicleClosed}
			if s.VehicleID != nil {
				who["vehicle_id"] = *s.VehicleID
			}
			seen = append(seen, map[string]any{"id": s.ID, "version": s.UpdatedAt, "occupant": who})
		}
		return seen
	}
	x := 60
	write := func(seen []map[string]any) *httptest.ResponseRecorder {
		x += 3
		return batchPut(t, h, hallID, map[string]any{"spots_seen": seen,
			"spots": []map[string]any{{"id": spots[2], "geometry": map[string]any{"x": x, "y": 1, "w": 2, "h": 2}}}})
	}
	for _, c := range []struct{ name, sql string }{
		{"needs power", `UPDATE vehicles SET needs_power=true WHERE id=$1`},
		{"kurz weg", `INSERT INTO vehicle_pauses (vehicle_id, start_date) VALUES ($1, CURRENT_DATE)`},
		{"kept for the return", `UPDATE vehicle_pauses SET prev_spot_id=(SELECT spot_id FROM vehicles WHERE id=$1) WHERE vehicle_id=$1`},
		{"back", `UPDATE vehicle_pauses SET ended=true, until=CURRENT_DATE WHERE vehicle_id=$1`},
		{"collected", `UPDATE vehicles SET status='collected' WHERE id=$1`},
		{"archived", `UPDATE vehicles SET archived=true WHERE id=$1`},
		{"off its spot", `UPDATE vehicles SET spot_id=NULL WHERE id=$1`},
	} {
		before := see()
		exec(c.sql, vid)
		if c.name != "archived" { // closed already once collected
			wantConflict(t, c.name, write(before), "spots_changed")
		}
		if rec := write(see()); rec.Code != http.StatusOK {
			t.Errorf("%s, as seen: %d %s", c.name, rec.Code, rec.Body.String())
		}
	}
	before := see()
	exec(`UPDATE vehicles SET spot_id=$2 WHERE id=$1`, other, spots[1])
	wantConflict(t, "someone on an empty spot", write(before), "spots_changed")
	// Who names no occupant is not held to one: placements and layouts rest on positions only.
	for _, s := range before {
		delete(s, "occupant")
	}
	if rec := write(before); rec.Code != http.StatusOK {
		t.Errorf("no occupant named: %d %s", rec.Code, rec.Body.String())
	}
}

// planState is everything a write of the hall could have changed: its layout, its spots and the
// vehicle. Read in a transaction that changes something, it is how all should be left after it.
func planState(t *testing.T, q rowQuerier, hallID, vid int64) (state string) {
	t.Helper()
	if err := q.QueryRow(t.Context(), `SELECT jsonb_build_array(v.spot_id, v.length_m, v.width_m, h.rev, h.geometry,
		(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM spots s WHERE s.hall_id = h.id))::text
		FROM vehicles v, halls h WHERE v.id=$1 AND h.id=$2`, vid, hallID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	return state
}

// The same change while the rearranging is on its way: it waits for the vehicle before it
// compares, whether it was to move that vehicle or to leave it where it is.
func TestRearrangeWaitsForWhoMayStay(t *testing.T) {
	h := testHandler(t)
	for _, moved := range []bool{true, false} {
		for _, c := range []struct {
			change string
			kept   bool // it has left, and its place is kept for the return
			sized  bool // drawn with the size of its tariff
		}{
			{change: `UPDATE vehicles SET needs_power=true WHERE id=$1`},
			{change: `WITH v AS (UPDATE vehicles SET updated_at=now() WHERE id=$1) INSERT INTO vehicle_pauses (vehicle_id, start_date) VALUES ($1, CURRENT_DATE)`},
			{change: `WITH v AS (UPDATE vehicles SET updated_at=now() WHERE id=$1) DELETE FROM vehicle_pauses WHERE vehicle_id=$1`, kept: true},
			{change: `UPDATE categories SET default_length_m=9 WHERE id=(SELECT category_id FROM vehicles WHERE id=$1)`, sized: true},
		} {
			hallID, spots := mkHallWithSpots(t, h, 2)
			_, vid, _ := seasonFixture(t, h, "")
			stand := `UPDATE vehicles SET spot_id=$2 WHERE id=$1`
			if c.kept {
				stand = `INSERT INTO vehicle_pauses (vehicle_id, start_date, prev_spot_id) VALUES ($1, CURRENT_DATE, $2)`
			}
			if _, err := h.Pool.Exec(t.Context(), stand, vid, spots[0]); err != nil {
				t.Fatal(err)
			}
			if c.sized {
				if _, err := h.Pool.Exec(t.Context(), `WITH v AS (UPDATE vehicles SET length_m=NULL, width_m=NULL WHERE id=$1 RETURNING category_id),
					s AS (UPDATE spots SET geometry='{"x":1,"y":1}' WHERE id=$2)
					UPDATE categories SET default_length_m=5, default_width_m=2 WHERE id=(SELECT category_id FROM v)`, vid, spots[0]); err != nil {
					t.Fatal(err)
				}
			}
			var seen []map[string]any
			for i, id := range spots {
				var version time.Time
				if err := h.Pool.QueryRow(t.Context(), `SELECT updated_at FROM spots WHERE id=$1`, id).Scan(&version); err != nil {
					t.Fatal(err)
				}
				who := map[string]any{"vehicle_id": 0}
				if i == 0 && c.kept {
					who["held"] = true
				} else if i == 0 {
					who["vehicle_id"] = vid
				}
				s := map[string]any{"id": id, "version": version, "occupant": who}
				if i == 0 && c.sized {
					s["w"], s["h"] = 5, 2
				}
				seen = append(seen, s)
			}
			move := map[string]any{"id": spots[1], "geometry": map[string]any{"x": 60, "y": 5, "w": 2, "h": 2}}
			if moved {
				move["id"] = spots[0]
				if !c.kept {
					move["vehicle_id"] = vid
				}
			}
			tx, err := h.Pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
			var backend int
			if err := tx.QueryRow(t.Context(), `SELECT pg_backend_pid()`).Scan(&backend); err != nil {
				t.Fatal(err)
			}
			if _, err := tx.Exec(t.Context(), c.change, vid); err != nil {
				t.Fatal(err)
			}
			answer := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				answer <- batchPut(t, h, hallID, map[string]any{"spots_seen": seen, "spots": []map[string]any{move}})
			}()
			waitBlockedBy(t, h, backend)
			want := planState(t, tx, hallID, vid)
			if err := tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			wantConflict(t, c.change, <-answer, "spots_changed")
			if got := planState(t, h.Pool, hallID, vid); got != want {
				t.Errorf("moved %v: refused, but left %s, want %s", moved, got, want)
			}
		}
	}
}

// Another default size of the tariff while a write is on its way that rests on the one the page
// showed: it waits for the tariff before it compares, whichever write it is.
func TestTariffSizeHoldsUntilTheWrite(t *testing.T) {
	h := testHandler(t)
	size, spotAt := map[string]any{"length_m": 5, "width_m": 2}, map[string]any{"x": 60, "y": 5, "w": 5, "h": 2}
	for _, c := range []struct {
		name   string
		stands bool
		send   func(hallID, spot, vid int64, version time.Time) *httptest.ResponseRecorder
		code   string
	}{
		{"placement", false, func(hallID, _, vid int64, _ time.Time) *httptest.ResponseRecorder {
			b, _ := json.Marshal(map[string]any{"vehicle_id": vid, "geometry": spotAt, "expect_size": size})
			return callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID), string(b))
		}, "resized"},
		{"batch", false, func(hallID, _, vid int64, _ time.Time) *httptest.ResponseRecorder {
			return batchPut(t, h, hallID, map[string]any{"place": []map[string]any{{"vehicle_id": vid, "geometry": spotAt, "expect_size": size}}})
		}, "resized"},
		{"previous place", false, func(_, spot, vid int64, _ time.Time) *httptest.ResponseRecorder {
			b, _ := json.Marshal(map[string]any{"vehicle_id": vid, "expect_size": size})
			return callJSONRaw(h, h.AssignSpotVehicle, http.MethodPut, "/", idStr(spot), string(b))
		}, "resized"},
		{"dimensions", false, func(_, _, vid int64, _ time.Time) *httptest.ResponseRecorder {
			b, _ := json.Marshal(map[string]any{"length_m": 6, "width_m": 2, "expect_dims": size})
			return callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/", idStr(vid), string(b))
		}, "resized"},
		{"dimensions on the plan", true, func(_, _, vid int64, _ time.Time) *httptest.ResponseRecorder {
			b, _ := json.Marshal(map[string]any{"length_m": 6, "width_m": 2, "expect_dims": size})
			return callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/", idStr(vid), string(b))
		}, "resized"},
		{"layout published", true, func(hallID, spot, _ int64, version time.Time) *httptest.ResponseRecorder {
			b, _ := json.Marshal(map[string]any{"geometry": map[string]any{"Wm": 90}, "rev": 0, "spots_seen": []map[string]any{{"id": spot, "version": version, "w": 5, "h": 2}}})
			return callJSONRaw(h, h.ApplyHallDraft, http.MethodPost, "/", idStr(hallID), string(b))
		}, "spots_changed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			hallID, spots := mkHallWithSpots(t, h, 1)
			_, vid, cat := seasonFixture(t, h, "")
			if _, err := h.Pool.Exec(t.Context(), `UPDATE categories SET default_length_m=5, default_width_m=2 WHERE id=$1`, cat); err != nil {
				t.Fatal(err)
			}
			if c.stands {
				if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET spot_id=$2 WHERE id=$1`, vid, spots[0]); err != nil {
					t.Fatal(err)
				}
			}
			var version time.Time
			if err := h.Pool.QueryRow(t.Context(), `SELECT updated_at FROM spots WHERE id=$1`, spots[0]).Scan(&version); err != nil {
				t.Fatal(err)
			}
			tx, err := h.Pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
			var backend int
			if err := tx.QueryRow(t.Context(), `UPDATE categories SET default_length_m=9 WHERE id=$1 RETURNING pg_backend_pid()`, cat).Scan(&backend); err != nil {
				t.Fatal(err)
			}
			answer := make(chan *httptest.ResponseRecorder, 1)
			go func() { answer <- c.send(hallID, spots[0], vid, version) }()
			waitBlockedBy(t, h, backend)
			want := planState(t, tx, hallID, vid)
			if err := tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			wantConflict(t, "another default size meanwhile", <-answer, c.code)
			if got := planState(t, h.Pool, hallID, vid); got != want {
				t.Errorf("refused, but left %s, want %s", got, want)
			}
		})
	}
}

// A spot written without the hall's lock while the spots seen are compared: the write waits for
// it and is refused, also where its entry names no version of its own.
func TestSpotsSeenHoldUntilTheWrite(t *testing.T) {
	h := testHandler(t)
	for _, way := range []string{"batch", "placement"} {
		t.Run(way, func(t *testing.T) {
			hallID, spots := mkHallWithSpots(t, h, 2)
			var seen []map[string]any
			for _, id := range spots {
				var version time.Time
				if err := h.Pool.QueryRow(t.Context(), `SELECT updated_at FROM spots WHERE id=$1`, id).Scan(&version); err != nil {
					t.Fatal(err)
				}
				seen = append(seen, map[string]any{"id": id, "version": version})
			}
			tx, err := h.Pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
			var backend int
			if err := tx.QueryRow(t.Context(), `UPDATE spots SET geometry='{"x":70,"y":1,"w":2,"h":2}', updated_at=clock_timestamp() WHERE id=$1 RETURNING pg_backend_pid()`, spots[0]).Scan(&backend); err != nil {
				t.Fatal(err)
			}
			_, vid, _ := seasonFixture(t, h, "")
			answer := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				if way == "batch" {
					answer <- batchPut(t, h, hallID, map[string]any{"spots_seen": seen,
						"spots": []map[string]any{{"id": spots[0], "geometry": map[string]any{"x": 60, "y": 5, "w": 2, "h": 2}}}})
					return
				}
				body, _ := json.Marshal(map[string]any{"vehicle_id": vid, "spots_seen": seen, "geometry": map[string]any{"x": 80, "y": 5, "w": 5, "h": 2}})
				answer <- callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/", idStr(hallID), string(body))
			}()
			waitBlockedBy(t, h, backend)
			want := planState(t, tx, hallID, vid)
			if err := tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			wantConflict(t, "written meanwhile", <-answer, "spots_changed")
			if got := planState(t, h.Pool, hallID, vid); got != want {
				t.Errorf("refused, but left %s, want %s", got, want)
			}
		})
	}
}

// A vehicle measured anew is not moved back, also where its footprint in the plan stayed as it
// was: the new length or width counts as a write of its spot.
func TestMoveBackRefusedOnceMeasuredAnew(t *testing.T) {
	h := testHandler(t)
	hallID, spots := mkHallWithSpots(t, h, 1)
	_, vid, _ := seasonFixture(t, h, "")
	if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET spot_id=$2, length_m=2, width_m=2 WHERE id=$1`, vid, spots[0]); err != nil {
		t.Fatal(err)
	}
	move := func(x int, version any) *httptest.ResponseRecorder {
		return batchPut(t, h, hallID, map[string]any{"spots": []map[string]any{{"id": spots[0], "vehicle_id": vid, "expect_version": version, "geometry": map[string]any{"x": x, "y": 5, "w": 2, "h": 2}}}})
	}
	rec := move(60, nil)
	var moved struct {
		Versions map[string]string `json:"versions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &moved); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("move: %d %s (%v)", rec.Code, rec.Body.String(), err)
	}
	version := moved.Versions[idStr(spots[0])]
	if rec := callJSONRaw(h, h.SetVehicleDimensions, http.MethodPut, "/", idStr(vid), `{"length_m":3,"width_m":2}`); rec.Code != http.StatusOK {
		t.Fatalf("dimensions: %d %s", rec.Code, rec.Body.String())
	}
	if w, l := storedSpotSize(t, h, spots[0]); w != 2 || l != 2 {
		t.Fatalf("footprint %v × %v, want it unchanged", w, l)
	}
	wantConflict(t, "measured anew", move(1, version), "changed")
}
