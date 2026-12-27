package handlers

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func idText(id int64) string { return strconv.FormatInt(id, 10) }

func mustExec(t *testing.T, h *Handler, sql string, args ...any) {
	t.Helper()
	if _, err := h.Pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func scalar[T any](t *testing.T, h *Handler, sql string, args ...any) T {
	t.Helper()
	var v T
	if err := h.Pool.QueryRow(t.Context(), sql, args...).Scan(&v); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return v
}

// A payment that arrives while the reminder is being prepared: the mail must not ask for it.
func TestReminderAsksOnlyForWhatIsStillOpen(t *testing.T) {
	for _, tc := range []struct {
		paid float64
		code int
		body string
	}{{42, http.StatusConflict, ""}, {12, http.StatusOK, "30,00"}} {
		h := testHandler(t)
		compliantSeller(t, h)
		sender := &captureSender{enabled: true}
		h.Mail = sender
		pid := createIntegrationPerson(t, h)
		mustExec(t, h, `UPDATE persons SET email='offen@example.com' WHERE id=$1`, pid)
		chargeFor(t, h, pid, 42)
		iv := createInvoice(t, h, pid)
		mustExec(t, h, `UPDATE invoices SET paid_amount=0 WHERE id=$1`, iv.ID)

		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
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
			done <- callJSON(h, h.RemindInvoice, http.MethodPost, "/api/invoices/x/remind", idText(iv.ID), nil)
		}()
		waitForLockWait(ctx, t, h, `SELECT email, first_name, last_name, anonymized FROM persons%`)
		if _, err := tx.Exec(ctx, `UPDATE invoices SET paid_amount=$2 WHERE id=$1`, iv.ID, tc.paid); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		rec := <-done
		if rec.Code != tc.code || (sender.calls > 0) != (tc.code == http.StatusOK) || !strings.Contains(sender.body, tc.body) || strings.Contains(sender.body, "Offener Betrag:   42") {
			t.Errorf("paid %.2f: %d %s, %d mails: %s", tc.paid, rec.Code, rec.Body.String(), sender.calls, sender.body)
		}
	}
}

func TestDamagedPartPaymentsAreNotReadAsUnpaid(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	id := mkRecurring(t, h, pid, 20, "2026-01-01")
	mustExec(t, h, `UPDATE recurring_charges SET paid_fixed='{"2026-01": "zwölf"}' WHERE id=$1`, id)
	if rc, err := scanRecurring(h.Pool.QueryRow(t.Context(), recurringSelect+` WHERE rc.id=$1`, id)); err == nil {
		t.Fatalf("read as %+v", rc.PaidFixed)
	}
}

func updateRecurring(h *Handler, id int64, amount float64, start, end string, vid *int64) *httptest.ResponseRecorder {
	return callJSON(h, h.UpdateRecurringCharge, http.MethodPut, "/api/recurring/x", idText(id),
		recurringRequest{Description: "Versicherung", Amount: &amount, Period: "monthly", StartDate: start, EndDate: &end, VehicleID: vid})
}

func TestPartPaidPeriodHoldsTheEndOfARecurringCharge(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2026-06-15"))
	id := mkRecurring(t, h, createIntegrationPerson(t, h), 20, "2026-01-01")
	mustExec(t, h, `UPDATE recurring_charges SET paid_fixed='{"2026-03": 12.5}' WHERE id=$1`, id)
	if rec := updateRecurring(h, id, 20, "2026-01-01", "2026-03-10", nil); rec.Code != http.StatusConflict {
		t.Fatalf("an end inside the part-paid period: %d %s", rec.Code, rec.Body.String())
	}
	if rec := updateRecurring(h, id, 20, "2026-01-01", "2026-12-31", nil); rec.Code != http.StatusOK {
		t.Fatalf("an end after it: %d %s", rec.Code, rec.Body.String())
	}
}

func TestInvoicedRecurringChargeKeepsItsVehicle(t *testing.T) {
	h := testHandler(t)
	compliantSeller(t, h)
	pinClock(h, bilDay(t, "2026-06-15"))
	pid := createIntegrationPerson(t, h)
	id := mkRecurring(t, h, pid, 20, "2026-04-01")
	vid := mkStoredVehicle(t, h, pid, 30, "2026-06-01")
	mustExec(t, h, `UPDATE vehicles SET paid=true WHERE id=$1`, vid)
	createInvoice(t, h, pid)
	if rec := updateRecurring(h, id, 20, "2026-04-01", "", &vid); rec.Code != http.StatusConflict {
		t.Fatalf("rebinding an invoiced charge: %d %s", rec.Code, rec.Body.String())
	}
}

// A charge dated ahead counts from its date on. Invoiced or paid ahead it counts at once,
// or the person would seem to have a credit.
func TestChargeDatedAheadCountsFromItsDateOn(t *testing.T) {
	h := testHandler(t)
	compliantSeller(t, h)
	pinClock(h, bilDay(t, "2026-06-15"))
	pid := createIntegrationPerson(t, h)
	check := func(what string, want float64) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		all, err := h.outstandingByPerson(req, 0)
		if err != nil {
			t.Fatal(err)
		}
		one, err := h.outstandingByPerson(req, pid)
		if err != nil {
			t.Fatal(err)
		}
		if st := personStatsT(t, h, pid); math.Abs(all[pid]-want)+math.Abs(one[pid]-want)+math.Abs(st.Balance-want) > 0.005 {
			t.Errorf("%s: list %.2f, single %.2f, person page %.2f, want %.2f", what, all[pid], one[pid], st.Balance, want)
		}
	}
	mkChargeP(t, h, pid, "heute", 10, "2026-06-15")
	check("due today", 10)
	mkChargeP(t, h, pid, "später", 100, "2026-08-01")
	check("dated ahead", 10)
	iv := createInvoice(t, h, pid)
	check("invoiced ahead", 110)
	if rec := callJSON(h, h.CancelInvoice, http.MethodPost, "/api/invoices/x/cancel", idText(iv.ID), nil); rec.Code >= 300 {
		t.Fatalf("cancel: %d %s", rec.Code, rec.Body.String())
	}
	check("invoice cancelled", 10)
	pinClock(h, bilDay(t, "2026-08-01"))
	check("its date has come", 110)
}

// The balance leaves a charge dated ahead out, so credit and the automatic allocation do,
// too: they would spend money that belongs to the Pauschale. Choosing it still works.
func TestChargeDatedAheadIsNotSettledByItself(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2026-06-15"))
	paid := func(id int64) bool { return scalar[bool](t, h, `SELECT paid FROM charges WHERE id=$1`, id) }
	pay := func(pid int64, body map[string]any) {
		t.Helper()
		if rec := callJSON(h, h.CreatePayment, http.MethodPost, "/api/persons/x/payments", idText(pid), body); rec.Code >= 300 {
			t.Fatalf("payment: %d %s", rec.Code, rec.Body.String())
		}
	}

	pid := createIntegrationPerson(t, h)
	mustExec(t, h, `INSERT INTO recurring_charges (person_id, description, amount, period, start_date) VALUES ($1, 'Strom', 500, 'monthly', '2026-06-01')`, pid)
	pay(pid, map[string]any{"amount": 510, "paid_on": "2026-06-15"})
	before := personStatsT(t, h, pid).Balance
	ahead := mkChargeP(t, h, pid, "später", 80, "2026-08-01")
	if rec := callJSON(h, h.ApplyCredit, http.MethodPost, "/api/persons/x/apply-credit", idText(pid), nil); rec.Code >= 300 {
		t.Fatalf("credit: %d %s", rec.Code, rec.Body.String())
	}
	if after := personStatsT(t, h, pid).Balance; paid(ahead) || math.Abs(after-before) > 0.005 {
		t.Errorf("credit settled a charge dated ahead: paid=%t, balance %.2f to %.2f", paid(ahead), before, after)
	}

	pid = createIntegrationPerson(t, h)
	now, ahead := mkChargeP(t, h, pid, "heute", 10, "2026-06-15"), mkChargeP(t, h, pid, "später", 80, "2026-08-01")
	pay(pid, map[string]any{"amount": 200, "paid_on": "2026-06-15", "allocate": true})
	if !paid(now) || paid(ahead) {
		t.Errorf("automatic allocation: today=%t ahead=%t", paid(now), paid(ahead))
	}
	rec := callJSON(h, h.OpenItems, http.MethodGet, "/api/persons/x/open-items", idText(pid), nil)
	if !strings.Contains(rec.Body.String(), `"due_from":"2026-08-01"`) {
		t.Errorf("open items: %s", rec.Body.String())
	}
	pay(pid, map[string]any{"amount": 80, "paid_on": "2026-06-15", "allocations": []map[string]any{{"kind": "charge", "id": ahead}}})
	if !paid(ahead) {
		t.Error("a chosen charge dated ahead stays open")
	}
}

func TestBillingAServiceTaskWithLongNames(t *testing.T) {
	h := testHandler(t)
	_, vid, _ := seasonFixture(t, h, "")
	service := scalar[int64](t, h, `INSERT INTO service_types (name, default_amount) VALUES ($1, 40) RETURNING id`, strings.Repeat("Ü", 45)+idText(vid%100000))
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM service_types WHERE id=$1`, service) })
	task := scalar[int64](t, h, `INSERT INTO service_tasks (title, scope, vehicle_id, service_type_id, interval_days) VALUES ($1, 'vehicle', $2, $3, 30) RETURNING id`, strings.Repeat("ö", 60), vid, service)
	rec := callJSON(h, h.CompleteServiceTask, http.MethodPost, "/api/service-tasks/x/done", idText(task), map[string]any{"vehicle_id": vid, "bill": true})
	if rec.Code >= 300 {
		t.Fatalf("complete: %d %s", rec.Code, rec.Body.String())
	}
	if desc := scalar[string](t, h, `SELECT description FROM charges WHERE vehicle_id=$1`, vid); len(desc) > maxNameLen || !strings.HasSuffix(desc, "ö") {
		t.Fatalf("description %d bytes: %q", len(desc), desc)
	}
	// The title is what tells two tasks of one service apart.
	mustExec(t, h, `UPDATE service_tasks SET title='Reifen links' WHERE id=$1`, task)
	mustExec(t, h, `DELETE FROM service_task_log WHERE task_id=$1`, task)
	if rec := callJSON(h, h.CompleteServiceTask, http.MethodPost, "/api/service-tasks/x/done", idText(task), map[string]any{"vehicle_id": vid, "bill": true}); rec.Code >= 300 {
		t.Fatalf("complete again: %d %s", rec.Code, rec.Body.String())
	}
	if desc := scalar[string](t, h, `SELECT description FROM charges WHERE vehicle_id=$1 ORDER BY id DESC LIMIT 1`, vid); len(desc) > maxNameLen ||
		!strings.HasPrefix(desc, "ÜÜÜ") || !strings.HasSuffix(desc, " – Reifen links") {
		t.Fatalf("description %d bytes: %q", len(desc), desc)
	}
}

func TestCancelledVehicleLeavesTheSchedule(t *testing.T) {
	h := testHandler(t)
	_, vid, _ := seasonFixture(t, h, "")
	mustExec(t, h, `INSERT INTO vehicle_pauses (vehicle_id, start_date, until) VALUES ($1, '2027-02-01', '2027-02-10')`, vid)
	count := func() (n int) {
		events, err := h.scheduleEvents(t.Context(), bilDay(t, "2027-01-01"), bilDay(t, "2027-12-31"))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range events {
			if e.VehicleID == vid {
				n++
			}
		}
		return n
	}
	if n := count(); n != 2 {
		t.Fatalf("stored vehicle: %d events, want 2", n)
	}
	mustExec(t, h, `UPDATE vehicles SET status='collected', end_date='2027-02-05' WHERE id=$1`, vid)
	if n := count(); n != 2 { // it left and was collected, but does not return
		t.Fatalf("collected vehicle: %d events, want 2", n)
	}
	mustExec(t, h, `UPDATE vehicles SET status='cancelled' WHERE id=$1`, vid)
	if n := count(); n != 0 {
		t.Fatalf("cancelled vehicle: %d events", n)
	}
}

func TestEndingSoonShowsOnlyOpenContracts(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2031-03-01"))
	_, vid, _ := seasonFixture(t, h, "2031-03-31")
	listed := func() bool {
		rec := callJSON(h, h.EndingSoon, http.MethodGet, "/api/vehicles/ending-soon?days=30", "", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("%d %s", rec.Code, rec.Body.String())
		}
		return strings.Contains(rec.Body.String(), fmt.Sprintf(`"id":%d,`, vid)) && strings.Contains(rec.Body.String(), `"days_left":30`)
	}
	if !listed() {
		t.Fatal("a contract that ends in 30 days is missing")
	}
	mustExec(t, h, `UPDATE vehicles SET status='collected' WHERE id=$1`, vid)
	if listed() {
		t.Fatal("a collected vehicle is listed")
	}
}

func TestTariffWithServiceTasksIsKept(t *testing.T) {
	h := testHandler(t)
	cat := scalar[int64](t, h, `INSERT INTO categories (name, default_monthly_cost, default_yearly_cost) VALUES ('Tarif mit Aufgabe', 1, 1) RETURNING id`)
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM categories WHERE id=$1`, cat) })
	task := scalar[int64](t, h, `INSERT INTO service_tasks (title, scope, category_id, interval_days) VALUES ('Batterie', 'category', $1, 30) RETURNING id`, cat)
	del := func() int {
		return callJSON(h, h.DeleteCategory, http.MethodDelete, "/api/categories/x", idText(cat), nil).Code
	}
	if code := del(); code != http.StatusConflict {
		t.Fatalf("delete with a task: %d", code)
	}
	mustExec(t, h, `DELETE FROM service_tasks WHERE id=$1`, task)

	// A task that is being added at the same moment counts as well.
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if err := tx.QueryRow(ctx, `INSERT INTO service_tasks (title, scope, category_id, interval_days) VALUES ('Reifen', 'category', $1, 30) RETURNING id`, cat).Scan(&task); err != nil {
		t.Fatal(err)
	}
	code := make(chan int, 1)
	go func() { code <- del() }()
	waitForLockWait(ctx, t, h, `%FROM categories%`)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := <-code; got != http.StatusConflict {
		t.Fatalf("delete while a task is added: %d", got)
	}
	mustExec(t, h, `DELETE FROM service_tasks WHERE id=$1`, task)
	if code := del(); code != http.StatusOK {
		t.Fatalf("delete without tasks: %d", code)
	}
}

// What the export writes, the import reads back, price included.
func TestExportedVehiclesKeepTheirPriceOnImport(t *testing.T) {
	h := testHandler(t)
	pid, vid, _ := seasonFixture(t, h, "")
	mustExec(t, h, `UPDATE persons SET first_name=$2 WHERE id=$1`, pid, "Rundreise"+idText(pid))
	for i, rate := range []float64{0, 1234.5} {
		plate := fmt.Sprintf("RT-%d%d", vid, i)
		mustExec(t, h, `UPDATE vehicles SET rate=$2, license_plate=$3 WHERE id=$1`, vid, rate, plate)
		r := httptest.NewRequest(http.MethodGet, "/api/export/vehicles.csv", nil)
		r.SetPathValue("entity", "vehicles")
		w := httptest.NewRecorder()
		h.ExportCSV(w, r)
		cr := csv.NewReader(strings.NewReader(strings.TrimPrefix(w.Body.String(), "\ufeff")))
		cr.Comma = ';'
		all, err := cr.ReadAll()
		if err != nil || len(all) < 2 {
			t.Fatalf("export: %d, %v", w.Code, err)
		}
		var b strings.Builder
		cw := csv.NewWriter(&b)
		cw.Comma = ';'
		_ = cw.Write(all[0])
		for _, row := range all[1:] {
			if row[0] == idText(vid) {
				_ = cw.Write(row)
			}
		}
		cw.Flush()
		mustExec(t, h, `UPDATE vehicles SET license_plate=$2 WHERE id=$1`, vid, "ALT"+idText(vid))
		iw := httptest.NewRecorder()
		h.ImportVehicles(iw, csvUpload(t, b.String()))
		if got := scalar[float64](t, h, `SELECT COALESCE((SELECT rate::float8 FROM vehicles WHERE license_plate=$1), -1)`, plate); got != rate {
			t.Errorf("price after the round trip: %v, want %v (%d %s)", got, rate, iw.Code, iw.Body.String())
		}
	}
}

// The year before 2025 was a leap year: its last day belongs to the comparison.
func TestPreviousYearIsComparedByCalendarDays(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2026-06-15"))
	prev := func() float64 {
		rec := callJSON(h, h.Overview, http.MethodGet, "/api/stats/overview?year=2025", "", nil)
		var out struct {
			Prev *float64 `json:"accrued_prev_year"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.Prev == nil {
			t.Fatalf("%d %s", rec.Code, rec.Body.String())
		}
		return *out.Prev
	}
	pid := createIntegrationPerson(t, h)
	mkChargeP(t, h, pid, "Jahr 2025", 1, "2025-03-01") // makes 2025 a year to choose
	before := prev()
	mkChargeP(t, h, pid, "Silvester", 70, "2024-12-31")
	if got := prev() - before; math.Abs(got-70) > 0.005 {
		t.Fatalf("31 December 2024 adds %.2f to the previous year, want 70", got)
	}
}

func vehicleForm(pid, cat int64, status, start, end string) map[string]any {
	m := map[string]any{"person_id": pid, "category_id": cat, "label": "Form", "license_plate": "", "billing_period": "monthly",
		"rate": 60, "start_date": start, "status": status}
	if end != "" {
		m["end_date"] = end
	}
	return m
}

// Closing a vehicle in its form ends its rent, even when the date is left out.
func TestClosedVehicleAlwaysHasAnEndDate(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2026-06-15"))
	pid, vid, cat := seasonFixture(t, h, "")
	end := func(id int64) string {
		return scalar[string](t, h, `SELECT COALESCE(end_date::text, 'none') FROM vehicles WHERE id=$1`, id)
	}
	put := func(status, start, date, want string) {
		t.Helper()
		rec := callJSON(h, h.UpdateVehicle, http.MethodPut, "/api/vehicles/x", idText(vid), vehicleForm(pid, cat, status, start, date))
		if rec.Code != http.StatusOK || end(vid) != want {
			t.Errorf("%s from %s with end %q: %d, end %s, want %s: %s", status, start, date, rec.Code, end(vid), want, rec.Body.String())
		}
	}
	put("stored", "2025-11-01", "", "none")
	put("stored", "2025-11-01", "2026-10-31", "2026-10-31") // an end known ahead is fine
	put("collected", "2025-11-01", "", "2026-10-31")
	mustExec(t, h, `UPDATE vehicles SET end_date=NULL WHERE id=$1`, vid)
	put("collected", "2025-11-01", "", "2026-06-15")
	put("stored", "2025-11-01", "", "none")
	put("collected", "2025-11-01", "2026-05-02", "2026-05-02")
	mustExec(t, h, `UPDATE vehicles SET end_date=NULL, status='reserved' WHERE id=$1`, vid)
	if rec := callJSON(h, h.UpdateVehicle, http.MethodPut, "/api/vehicles/x", idText(vid), vehicleForm(pid, cat, "collected", "2026-08-01", "")); rec.Code != http.StatusBadRequest {
		t.Errorf("collected before it starts: %d", rec.Code)
	}
	put("cancelled", "2026-08-01", "", "2026-08-01")

	rec := callJSON(h, h.CreateVehicle, http.MethodPost, "/api/vehicles", "", vehicleForm(pid, cat, "collected", "2026-01-01", ""))
	var created struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if rec.Code != http.StatusCreated || end(created.ID) != "2026-06-15" {
		t.Errorf("new collected vehicle: %d %s", rec.Code, rec.Body.String())
	}
}

// A vehicle that leaves for good while it is "kurz weg" gives up the spot kept for it.
func TestClosedVehicleGivesUpItsPausedSpot(t *testing.T) {
	h := testHandler(t)
	pinClock(h, bilDay(t, "2026-06-15"))
	for name, closeIt := range map[string]func(pid, vid, cat int64) int{
		"slider": func(_, vid, _ int64) int { return changeStatus(t, h, vid, map[string]any{"status": "collected"}).Code },
		"form": func(pid, vid, cat int64) int {
			return callJSON(h, h.UpdateVehicle, http.MethodPut, "/api/vehicles/x", idText(vid), vehicleForm(pid, cat, "collected", "2025-11-01", "")).Code
		},
	} {
		pid, vid, cat := seasonFixture(t, h, "")
		garage := scalar[int64](t, h, `INSERT INTO garages (name) VALUES ('Garage '||$1) RETURNING id`, idText(vid))
		t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM garages WHERE id=$1`, garage) })
		hall := scalar[int64](t, h, `INSERT INTO halls (garage_id, name) VALUES ($1, 'Halle') RETURNING id`, garage)
		spot := scalar[int64](t, h, `INSERT INTO spots (hall_id, label) VALUES ($1, 'A1') RETURNING id`, hall)
		mustExec(t, h, `UPDATE vehicles SET spot_id=$2 WHERE id=$1`, vid, spot)
		p, code, msg := startPause(t, h, vid, `{"from":"2026-05-01","hold_spot":false}`)
		if p == nil {
			t.Fatalf("pause: %d %s", code, msg)
		}
		due := func() bool {
			return strings.Contains(callJSON(h, h.PausesDue, http.MethodGet, "/api/pauses/due", "", nil).Body.String(), fmt.Sprintf(`"pause_id":%d,`, p.ID))
		}
		if !due() {
			t.Errorf("%s: a pause that runs for 45 days is not on the list", name)
		}
		if code := closeIt(pid, vid, cat); code != http.StatusOK {
			t.Fatalf("%s: %d", name, code)
		}
		if due() {
			t.Errorf("%s: the closed vehicle is still expected back", name)
		}
		if rec := callJSONRaw(h, h.ReturnFromPause, http.MethodPost, "/api/vehicle-pauses/x/return", idText(p.ID), `{"on":"2026-06-10"}`); rec.Code != http.StatusOK {
			t.Fatalf("%s: return %d %s", name, rec.Code, rec.Body.String())
		}
		if scalar[bool](t, h, `SELECT EXISTS (SELECT 1 FROM vehicles WHERE spot_id=$1)`, spot) {
			t.Errorf("%s: the collected vehicle stands on its spot again", name)
		}
	}
}

func TestDepositHoldsTheOwnerOfAVehicle(t *testing.T) {
	h := testHandler(t)
	pid, vid, cat := seasonFixture(t, h, "")
	other := createIntegrationPerson(t, h)
	mustExec(t, h, `INSERT INTO deposits (person_id, vehicle_id, kind, amount, booked_on, method) VALUES ($1, $2, 'erhalten', 100, '2026-01-01', 'bar')`, pid, vid)
	if rec := callJSON(h, h.UpdateVehicle, http.MethodPut, "/api/vehicles/x", idText(vid), vehicleForm(other, cat, "stored", "2025-11-01", "")); rec.Code != http.StatusConflict {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

// Two people with one address: only the name can tell whose vehicle it is.
func TestImportDoesNotGuessBetweenPeopleWithOneEmail(t *testing.T) {
	h := testHandler(t)
	_, _, cat := seasonFixture(t, h, "")
	tariff := scalar[string](t, h, `SELECT name FROM categories WHERE id=$1`, cat)
	tag := idText(time.Now().UnixNano())
	var ids [2]int64
	for i, first := range []string{"Anna", "Bert"} {
		ids[i] = scalar[int64](t, h, `INSERT INTO persons (first_name, last_name, email) VALUES ($1, 'Integration', $2) RETURNING id`, first+tag, "paar"+tag+"@example.com")
	}
	w := httptest.NewRecorder()
	h.ImportVehicles(w, csvUpload(t, "email;person;kategorie;beginn;kennzeichen;status;ende\n"+
		"paar"+tag+"@example.com;;"+tariff+";01.01.2026;P1-"+tag+";;\n"+
		"paar"+tag+"@example.com;Bert"+tag+" Integration;"+tariff+";01.01.2026;P2-"+tag+";;\n"+
		"paar"+tag+"@example.com;Bert"+tag+" Integration;"+tariff+";01.01.2026;P3-"+tag+";abgeholt;\n"+
		"paar"+tag+"@example.com;Bert"+tag+" Integration;"+tariff+";01.01.2026;P4-"+tag+";abgeholt;01.03.2026\n"))
	const owner = `SELECT COALESCE((SELECT person_id FROM vehicles WHERE license_plate=$1), 0)`
	for plate, want := range map[string]int64{"P1-": 0, "P2-": ids[1], "P3-": 0, "P4-": ids[1]} {
		if got := scalar[int64](t, h, owner, plate+tag); got != want {
			t.Errorf("%s belongs to %d, want %d: %s", plate, got, want, w.Body.String())
		}
	}
}
