package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func runDeleteCheck(t *testing.T, fn http.HandlerFunc, id int64) deleteCheck {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/delete-check", nil)
	req.SetPathValue("id", strconv.FormatInt(id, 10))
	rec := httptest.NewRecorder()
	fn(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete-check: status %d body %s", rec.Code, rec.Body.String())
	}
	var out deleteCheck
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode delete-check: %v", err)
	}
	return out
}

func auditDeletes(t *testing.T, h *Handler, entity string, id int64) int {
	t.Helper()
	var n int
	if err := h.Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM audit_log WHERE action='delete' AND entity=$1 AND entity_id=$2`, entity, id).Scan(&n); err != nil {
		t.Fatalf("count audit rows: %v", err)
	}
	return n
}

// The preview must answer like the real DELETE and leave no trace: the row stays,
// and the audit log gets no "delete" entry for something that was only asked about.
func TestVehicleDeleteCheckChangesNothing(t *testing.T) {
	h := testHandler(t)
	vid := seedHandoverVehicle(t, h)
	ctx := context.Background()

	if got := runDeleteCheck(t, h.VehicleDeleteCheck, vid); !got.Deletable || got.Reason != "" {
		t.Fatalf("a plain vehicle must be deletable, got %+v", got)
	}
	var exists bool
	if err := h.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM vehicles WHERE id=$1)`, vid).Scan(&exists); err != nil || !exists {
		t.Fatalf("the check must not delete the vehicle (exists=%v, err=%v)", exists, err)
	}
	if n := auditDeletes(t, h, "vehicle", vid); n != 0 {
		t.Errorf("the check must not write to the audit log, found %d delete rows", n)
	}

	// Same refusal, same sentence as DeleteVehicle.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET paid=TRUE WHERE id=$1`, vid); err != nil {
		t.Fatalf("mark paid: %v", err)
	}
	got := runDeleteCheck(t, h.VehicleDeleteCheck, vid)
	if got.Deletable || !strings.Contains(got.Reason, "als bezahlt erfasst") {
		t.Errorf("a vehicle marked paid must be reported as blocked, got %+v", got)
	}
	dreq := httptest.NewRequest(http.MethodDelete, "/api/vehicles/"+strconv.FormatInt(vid, 10), nil)
	dreq.SetPathValue("id", strconv.FormatInt(vid, 10))
	drec := httptest.NewRecorder()
	h.DeleteVehicle(drec, dreq)
	if drec.Code != http.StatusConflict || !strings.Contains(drec.Body.String(), got.Reason) {
		t.Errorf("DeleteVehicle must refuse with the previewed reason, got %d %s", drec.Code, drec.Body.String())
	}

	req := httptest.NewRequest(http.MethodGet, "/delete-check", nil)
	req.SetPathValue("id", "999999999")
	rec := httptest.NewRecorder()
	h.VehicleDeleteCheck(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("unknown vehicle: want 404, got %d", rec.Code)
	}
}

func TestPersonDeleteCheckListsVehiclesAndChangesNothing(t *testing.T) {
	h := testHandler(t)
	vid := seedHandoverVehicle(t, h)
	ctx := context.Background()
	var pid int64
	if err := h.Pool.QueryRow(ctx, `UPDATE vehicles SET label='Check-Camper', license_plate='W-CHECK 1' WHERE id=$1 RETURNING person_id`, vid).Scan(&pid); err != nil {
		t.Fatalf("label vehicle: %v", err)
	}

	got := runDeleteCheck(t, h.PersonDeleteCheck, pid)
	if !got.Deletable || got.Reason != "" {
		t.Fatalf("a person without protected records must be deletable, got %+v", got)
	}
	if len(got.Vehicles) != 1 || got.Vehicles[0].Label != "Check-Camper" || got.Vehicles[0].LicensePlate != "W-CHECK 1" {
		t.Errorf("the check must list the vehicles that go with the person, got %+v", got.Vehicles)
	}
	var persons, vehicles, erasures int
	if err := h.Pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM persons WHERE id=$1),
		(SELECT count(*) FROM vehicles WHERE person_id=$1),
		(SELECT count(*) FROM parkrr_control.erasures WHERE person_id=$1)`, pid).Scan(&persons, &vehicles, &erasures); err != nil {
		t.Fatalf("count: %v", err)
	}
	if persons != 1 || vehicles != 1 || erasures != 0 {
		t.Errorf("the check must change nothing: persons=%d vehicles=%d erasures=%d", persons, vehicles, erasures)
	}
	if n := auditDeletes(t, h, "person", pid); n != 0 {
		t.Errorf("the check must not write to the audit log, found %d delete rows", n)
	}

	if _, err := h.Pool.Exec(ctx, `INSERT INTO payments (person_id, amount, method) VALUES ($1, 50, 'bar')`, pid); err != nil {
		t.Fatalf("book payment: %v", err)
	}
	got = runDeleteCheck(t, h.PersonDeleteCheck, pid)
	if got.Deletable || !strings.Contains(got.Reason, "erfasste Zahlungen") {
		t.Errorf("a person with a booked payment must be reported as blocked, got %+v", got)
	}

	req := httptest.NewRequest(http.MethodGet, "/delete-check", nil)
	req.SetPathValue("id", "999999999")
	rec := httptest.NewRecorder()
	h.PersonDeleteCheck(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("unknown person: want 404, got %d", rec.Code)
	}
}
