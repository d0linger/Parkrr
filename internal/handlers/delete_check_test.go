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
	req := httptest.NewRequest(http.MethodPost, "/delete-check", nil)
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

	req := httptest.NewRequest(http.MethodPost, "/delete-check", nil)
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

	req := httptest.NewRequest(http.MethodPost, "/delete-check", nil)
	req.SetPathValue("id", "999999999")
	rec := httptest.NewRecorder()
	h.PersonDeleteCheck(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("unknown person: want 404, got %d", rec.Code)
	}
}

// The confirmation names what goes: a vehicle's owner, a person's vehicles. The
// server deletes only while that is still true, in the committing transaction.
func TestDeleteVerifiesTheConfirmedScope(t *testing.T) {
	h := testHandler(t)
	vid := seedHandoverVehicle(t, h)
	ctx := context.Background()
	vids := strconv.FormatInt(vid, 10)
	var pid int64
	if err := h.Pool.QueryRow(ctx, `SELECT person_id FROM vehicles WHERE id=$1`, vid).Scan(&pid); err != nil {
		t.Fatalf("owner: %v", err)
	}
	pids := strconv.FormatInt(pid, 10)
	other := strconv.FormatInt(pid+100000, 10)
	count := func(query string, args ...any) int {
		t.Helper()
		var n int
		if err := h.Pool.QueryRow(ctx, query, args...).Scan(&n); err != nil {
			t.Fatalf("count: %v", err)
		}
		return n
	}

	// Vehicle: confirmed under another owner's name.
	rec := callJSONRaw(h, h.VehicleDeleteCheck, http.MethodPost, "/delete-check", vids, `{"expect_person_id":`+other+`}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), vehicleDeleteOwnerChanged) {
		t.Errorf("preview with a stale owner: %d %s", rec.Code, rec.Body.String())
	}
	rec = callJSONRaw(h, h.DeleteVehicle, http.MethodDelete, "/api/vehicles/x", vids, `{"expect_person_id":`+other+`}`)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), vehicleDeleteOwnerChanged) {
		t.Errorf("DeleteVehicle with a stale owner: %d %s", rec.Code, rec.Body.String())
	}
	if count(`SELECT count(*) FROM vehicles WHERE id=$1`, vid) != 1 {
		t.Fatal("a vehicle confirmed under another owner must stay")
	}

	// Handover: the form was opened for another owner.
	body := `{"direction":"einlagerung","expect_person_id":` + other + `}`
	if rec = callJSONRaw(h, h.CreateHandover, http.MethodPost, "/api/vehicles/x/handovers", vids, body); rec.Code != http.StatusConflict {
		t.Errorf("CreateHandover with a stale owner: %d %s", rec.Code, rec.Body.String())
	}
	if count(`SELECT count(*) FROM handover_protocols WHERE vehicle_id=$1`, vid) != 0 {
		t.Error("a protocol opened for another owner must not be stored")
	}
	body = `{"direction":"einlagerung","expect_person_id":` + pids + `}`
	if rec = callJSONRaw(h, h.CreateHandover, http.MethodPost, "/api/vehicles/x/handovers", "999999999", body); rec.Code != http.StatusNotFound {
		t.Errorf("CreateHandover for an unknown vehicle: want 404, got %d", rec.Code)
	}

	// Access medium: the loan the operator looked at is no longer the open one.
	var mid, loan int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO access_media (kind, label) VALUES ('karte', 'Scope-'||$1) RETURNING id`, vids).Scan(&mid); err != nil {
		t.Fatalf("medium: %v", err)
	}
	if err := h.Pool.QueryRow(ctx, `INSERT INTO access_media_loans (medium_id, person_id, issued_on) VALUES ($1, $2, CURRENT_DATE) RETURNING id`, mid, pid).Scan(&loan); err != nil {
		t.Fatalf("loan: %v", err)
	}
	mids := strconv.FormatInt(mid, 10)
	if rec = callJSONRaw(h, h.ReturnAccessMedium, http.MethodPost, "/api/access-media/x/return", mids, `{"loan_id":`+strconv.FormatInt(loan+100000, 10)+`}`); rec.Code != http.StatusConflict {
		t.Errorf("return of another loan: want 409, got %d %s", rec.Code, rec.Body.String())
	}
	if count(`SELECT count(*) FROM access_media_loans WHERE id=$1 AND returned_on IS NULL`, loan) != 1 {
		t.Error("the open loan must stay open when another loan was meant")
	}
	if rec = callJSONRaw(h, h.ReturnAccessMedium, http.MethodPost, "/api/access-media/x/return", mids, `{"loan_id":`+strconv.FormatInt(loan, 10)+`}`); rec.Code != http.StatusOK {
		t.Errorf("return of the loan that was meant: %d %s", rec.Code, rec.Body.String())
	}

	// Person: the confirmation listed no vehicle, but one is there.
	rec = callJSONRaw(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", pids, `{"expect_vehicle_ids":[]}`)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), personDeleteScopeChanged) {
		t.Errorf("DeletePerson with a stale vehicle list: %d %s", rec.Code, rec.Body.String())
	}
	rec = callJSONRaw(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", pids, `{"expect_vehicle_ids":[`+vids+`,`+vids+`]}`)
	if rec.Code != http.StatusConflict {
		t.Errorf("a repeated id must not stand in for a second vehicle: %d", rec.Code)
	}
	if count(`SELECT count(*) FROM persons WHERE id=$1`, pid) != 1 {
		t.Fatal("a person confirmed with another vehicle list must stay")
	}
	// A person without vehicles: the preview says so with an empty list, not with a
	// missing field, so that the browser can ask for exactly "none".
	var lone int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO persons (first_name, last_name) VALUES ('Ohne', 'Gefährt') RETURNING id`).Scan(&lone); err != nil {
		t.Fatalf("person: %v", err)
	}
	rec = callJSONRaw(h, h.PersonDeleteCheck, http.MethodPost, "/delete-check", strconv.FormatInt(lone, 10), `{}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"vehicles":[]`) {
		t.Errorf("preview for a person without vehicles must carry an empty list: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET person_id=$1 WHERE id=$2`, lone, vid); err != nil {
		t.Fatalf("move vehicle: %v", err)
	}
	rec = callJSONRaw(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", strconv.FormatInt(lone, 10), `{"expect_vehicle_ids":[]}`)
	if rec.Code != http.StatusConflict {
		t.Errorf("a vehicle that arrived after an empty preview must stop the deletion: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET person_id=$1 WHERE id=$2`, pid, vid); err != nil {
		t.Fatalf("move vehicle back: %v", err)
	}

	// The list the preview returns is the list the DELETE accepts.
	got := runDeleteCheck(t, h.PersonDeleteCheck, pid)
	if len(got.Vehicles) != 1 || got.Vehicles[0].ID != vid {
		t.Fatalf("preview list: %+v", got.Vehicles)
	}
	rec = callJSONRaw(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", pids, `{"expect_vehicle_ids":[`+vids+`]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("DeletePerson with the previewed list: %d %s", rec.Code, rec.Body.String())
	}
	if count(`SELECT count(*) FROM persons WHERE id=$1`, pid)+count(`SELECT count(*) FROM vehicles WHERE id=$1`, vid) != 0 {
		t.Error("person and vehicle must be gone")
	}
}
