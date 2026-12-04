//go:build integration

package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"testing"
)

func TestServiceBillingFailuresAreAtomic(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	pid, vid, _ := seasonFixture(t, h, "")
	name := fmt.Sprintf("Service fixture %d", vid)
	var serviceID, taskID int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO service_types (name,default_amount) VALUES ($1,15) RETURNING id`, name).Scan(&serviceID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM service_types WHERE id=$1`, serviceID) })
	if err := h.Pool.QueryRow(ctx, `INSERT INTO service_tasks (title,scope,vehicle_id,interval_days,service_type_id) VALUES ($1,'vehicle',$2,7,$3) RETURNING id`, name, vid, serviceID).Scan(&taskID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM service_tasks WHERE id=$1`, taskID) })
	complete := func() (int, int64) {
		w := callJSONRaw(h, h.CompleteServiceTask, http.MethodPost, "/api/service-tasks/x/done", strconv.FormatInt(taskID, 10), fmt.Sprintf(`{"vehicle_id":%d,"bill":true}`, vid))
		var out struct{ ID int64 }
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out.ID
	}
	undo := func(id int64) int {
		return callJSON(h, h.UndoServiceTask, http.MethodDelete, "/api/service-task-log/x", strconv.FormatInt(id, 10), nil).Code
	}
	// Each constraint rejects exactly one write for this fixture. NOT VALID
	// leaves existing rows alone and PostgreSQL enforces it on new writes.
	failDuring := func(t *testing.T, table, condition string) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, "ALTER TABLE "+table+" ADD CONSTRAINT service_fixture_failure CHECK ("+condition+") NOT VALID"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := h.Pool.Exec(context.Background(), "ALTER TABLE "+table+" DROP CONSTRAINT service_fixture_failure"); err != nil {
				t.Error(err)
			}
		})
	}
	for _, step := range []struct{ name, table, condition string }{
		{"completion insert", "service_task_log", fmt.Sprintf("task_id <> %d", taskID)},
		{"charge insert", "charges", fmt.Sprintf("person_id <> %d", pid)},
		{"charge audit", "audit_log", fmt.Sprintf("summary <> 'added charge Service fixture %d'", vid)},
		{"charge link", "service_task_log", fmt.Sprintf("task_id <> %d OR charge_id IS NULL", taskID)},
		{"completion audit", "audit_log", fmt.Sprintf("summary <> 'Serviceaufgabe erledigt: Service fixture %d'", vid)},
	} {
		t.Run(step.name, func(t *testing.T) {
			failDuring(t, step.table, step.condition)
			if code, _ := complete(); code != http.StatusInternalServerError {
				t.Fatalf("completion status %d", code)
			}
			if n := integrityCount(t, h, `SELECT count(*) FROM service_task_log WHERE task_id=$1`, taskID); n != 0 {
				t.Fatalf("completion survived failure: %d", n)
			}
			if n := integrityCount(t, h, `SELECT count(*) FROM charges WHERE person_id=$1`, pid); n != 0 {
				t.Fatalf("charge survived failure: %d", n)
			}
			if n := integrityCount(t, h, `SELECT count(*) FROM audit_log WHERE summary IN ($1,$2)`, "added charge "+name, "Serviceaufgabe erledigt: "+name); n != 0 {
				t.Fatalf("audit survived failure: %d", n)
			}
		})
	}
	code, logID := complete()
	if code != http.StatusCreated || logID == 0 {
		t.Fatalf("retry: %d id %d", code, logID)
	}
	if n := integrityCount(t, h, `SELECT count(*) FROM service_task_log l JOIN charges c ON c.id=l.charge_id WHERE l.id=$1 AND c.person_id=$2`, logID, pid); n != 1 {
		t.Fatalf("linked charges: %d", n)
	}
	t.Run("undo audit failure", func(t *testing.T) {
		failDuring(t, "audit_log", fmt.Sprintf("entity <> 'service_task_log' OR entity_id <> %d OR action <> 'delete'", logID))
		if got := undo(logID); got != http.StatusInternalServerError {
			t.Fatalf("undo status: %d", got)
		}
		if n := integrityCount(t, h, `SELECT count(*) FROM service_task_log l JOIN charges c ON c.id=l.charge_id WHERE l.id=$1`, logID); n != 1 {
			t.Fatalf("undo failure left %d linked rows", n)
		}
	})
	t.Run("undo financially locked completion", func(t *testing.T) {
		var paymentID int64
		if err := h.Pool.QueryRow(ctx, `INSERT INTO payments (person_id,amount,paid_on)
			VALUES ($1,15,CURRENT_DATE) RETURNING id`, pid).Scan(&paymentID); err != nil {
			t.Fatal(err)
		}
		if _, err := h.Pool.Exec(ctx, `INSERT INTO payment_allocations(payment_id,kind,ref_id,amount)
			SELECT $1,'charge',charge_id,15 FROM service_task_log WHERE id=$2`, paymentID, logID); err != nil {
			t.Fatal(err)
		}
		if got := undo(logID); got != http.StatusConflict {
			t.Fatalf("undo status: %d", got)
		}
		if n := integrityCount(t, h, `SELECT count(*) FROM service_task_log l JOIN charges c ON c.id=l.charge_id WHERE l.id=$1`, logID); n != 1 {
			t.Fatalf("locked undo left %d linked rows", n)
		}
		if _, err := h.Pool.Exec(ctx, `DELETE FROM payment_allocations WHERE payment_id=$1`, paymentID); err != nil {
			t.Fatal(err)
		}
	})
	if got := undo(logID); got != http.StatusOK {
		t.Fatalf("undo retry: %d", got)
	}
	if n := integrityCount(t, h, `SELECT count(*) FROM charges WHERE person_id=$1`, pid); n != 0 {
		t.Fatalf("charge remains after undo: %d", n)
	}
}
