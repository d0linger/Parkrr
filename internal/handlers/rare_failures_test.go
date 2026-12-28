package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// A deletion, its preview and an anonymisation take the person and then the vehicles. Whoever
// holds a vehicle and then wants the person ends in a deadlock with them. PostgreSQL calls off
// the one that waited first: they start again instead of failing.
func TestPersonWritesSurviveADeadlock(t *testing.T) {
	h := testHandler(t)
	for _, c := range []struct {
		name, method string
		run          http.HandlerFunc
		gone         string
	}{
		{"deleted", http.MethodDelete, h.DeletePerson, `SELECT NOT EXISTS(SELECT 1 FROM persons WHERE id=$1)`},
		{"checked", http.MethodPost, h.PersonDeleteCheck, `SELECT EXISTS(SELECT 1 FROM persons WHERE id=$1)`},
		{"anonymised", http.MethodPost, h.AnonymizePerson, `SELECT anonymized FROM persons WHERE id=$1`},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			pid, vid, _ := seasonFixture(t, h, "")
			purgePersonByID(t, h, pid)
			if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET archived=true WHERE id=$1`, vid); err != nil {
				t.Fatal(err)
			}
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			// The other side takes long to notice, so that the request is the one called off.
			if _, err := tx.Exec(ctx, `SET LOCAL deadlock_timeout='10s'`); err != nil {
				t.Fatal(err)
			}
			if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR SHARE`, vid); err != nil {
				t.Fatal(err)
			}
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- callJSONRaw(h, c.run, c.method, "/api/persons/x", idStr(pid), "") }()
			waitForLockWait(ctx, t, h, "%vehicles%")
			if _, err := tx.Exec(ctx, `SELECT 1 FROM persons WHERE id=$1 FOR SHARE`, pid); err != nil {
				t.Fatalf("the other side was called off: %v", err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			if w := <-done; w.Code != http.StatusOK {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			var ok bool
			if err := h.Pool.QueryRow(ctx, c.gone, pid).Scan(&ok); err != nil || !ok {
				t.Fatalf("not carried out: %v %v", ok, err)
			}
		})
	}
}

// The price adjustment with notices takes the persons before their vehicles, as a deletion does:
// while it waits for a person it holds none of the vehicles.
func TestIndexationTakesPersonsBeforeVehicles(t *testing.T) {
	h := testHandler(t)
	h.Mail = &attachSender{}
	h.Now = func() time.Time { return monthsDay("2094-09-16") }
	pid, vid, cat := seasonFixture(t, h, "")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	for _, sql := range []string{
		`UPDATE persons SET email='cpi-order@example.invalid' WHERE id=` + idStr(pid),
		`INSERT INTO cpi_values(month,value) VALUES ('2094-07-01',100), ('2094-08-01',110)`,
		`UPDATE categories SET index_base_month='2094-07-01', index_threshold=5 WHERE id=` + idStr(cat),
	} {
		if _, err := h.Pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM cpi_values WHERE month IN ('2094-07-01','2094-08-01')`)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM mail_outbox WHERE kind='price_change' AND ref_id=$1`, vid)
	})
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM persons WHERE id=$1 FOR UPDATE`, pid); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- callJSONRaw(h, h.ApplyIndexation, http.MethodPost, "/api/indexation/apply", "",
			`{"month":"2094-08","category_ids":[`+strconv.FormatInt(cat, 10)+`],"notify":true}`)
	}()
	waitForLockWait(ctx, t, h, "%FROM persons%FOR SHARE%")
	if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR UPDATE NOWAIT`, vid); err != nil {
		t.Fatalf("the adjustment holds a vehicle while it waits for its person: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if w := <-done; w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var notices int
	if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM mail_outbox WHERE kind='price_change' AND ref_id=$1`, vid).Scan(&notices); err != nil || notices != 1 {
		t.Fatalf("%d notices (%v), want 1", notices, err)
	}
}

// The plan lists the vehicles by label; whoever takes several takes them by id.
func TestIndexationTakesVehiclesInOrder(t *testing.T) {
	h := testHandler(t)
	h.Now = func() time.Time { return monthsDay("2094-09-16") }
	_, first, cat := seasonFixture(t, h, "")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var second int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO vehicles (person_id, category_id, label, start_date, billing_period, status, rate)
		SELECT person_id, category_id, 'A', start_date, billing_period, status, rate FROM vehicles WHERE id=$1 RETURNING id`, first).Scan(&second); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		`UPDATE vehicles SET label='Z' WHERE id=` + idStr(first),
		`INSERT INTO cpi_values(month,value) VALUES ('2094-07-01',100), ('2094-08-01',110)`,
		`UPDATE categories SET index_base_month='2094-07-01', index_threshold=5 WHERE id=` + idStr(cat),
	} {
		if _, err := h.Pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM cpi_values WHERE month IN ('2094-07-01','2094-08-01')`)
	})
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR UPDATE`, first); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- callJSONRaw(h, h.ApplyIndexation, http.MethodPost, "/api/indexation/apply", "",
			`{"month":"2094-08","category_ids":[`+strconv.FormatInt(cat, 10)+`],"notify":false}`)
	}()
	waitForLockWait(ctx, t, h, "%FROM vehicles%FOR SHARE%")
	if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR UPDATE NOWAIT`, second); err != nil {
		t.Fatalf("the adjustment holds the later vehicle while it waits for the earlier one: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if w := <-done; w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var changes int
	if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM vehicle_rate_changes WHERE vehicle_id IN ($1,$2)`, first, second).Scan(&changes); err != nil || changes != 2 {
		t.Fatalf("%d price changes (%v), want 2", changes, err)
	}
}

// A copy that waits for a change of its person or its tariff starts again on the new stand.
func TestDuplicateVehicleSurvivesAParallelChange(t *testing.T) {
	h := testHandler(t)
	for _, c := range []struct {
		name, lock, change string
		want               int
	}{
		{"person changed", `SELECT 1 FROM persons WHERE id=(SELECT person_id FROM vehicles WHERE id=$1) FOR UPDATE`,
			`UPDATE persons SET notes='nachher' WHERE id=(SELECT person_id FROM vehicles WHERE id=$1)`, http.StatusCreated},
		{"tariff changed", `SELECT 1 FROM categories WHERE id=(SELECT category_id FROM vehicles WHERE id=$1) FOR UPDATE`,
			`UPDATE categories SET index_threshold=7 WHERE id=(SELECT category_id FROM vehicles WHERE id=$1)`, http.StatusCreated},
		{"person deleted", `SELECT 1 FROM persons WHERE id=(SELECT person_id FROM vehicles WHERE id=$1) FOR UPDATE`,
			`DELETE FROM persons WHERE id=(SELECT person_id FROM vehicles WHERE id=$1)`, http.StatusNotFound},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			pid, vid, _ := seasonFixture(t, h, "")
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			if _, err := tx.Exec(ctx, c.lock, vid); err != nil {
				t.Fatal(err)
			}
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				done <- callJSONRaw(h, h.DuplicateVehicle, http.MethodPost, "/api/vehicles/x/duplicate", idStr(vid), `{"start_date":"2099-01-01"}`)
			}()
			waitForLockWait(ctx, t, h, "%INSERT INTO vehicles%")
			if _, err := tx.Exec(ctx, c.change, vid); err != nil {
				t.Fatal(err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			if w := <-done; w.Code != c.want {
				t.Fatalf("%d %s, want %d", w.Code, w.Body.String(), c.want)
			}
			var copies int
			if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM vehicles WHERE person_id=$1 AND start_date='2099-01-01'`, pid).Scan(&copies); err != nil {
				t.Fatal(err)
			}
			if want := map[bool]int{true: 1}[c.want == http.StatusCreated]; copies != want {
				t.Fatalf("%d copies, want %d", copies, want)
			}
		})
	}
}
