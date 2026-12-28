//go:build integration

package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// Regression tests for the security audit of 2026-12-11.

func feedCount(t *testing.T, h *Handler, uid int64) int {
	t.Helper()
	var n int
	if err := h.Pool.QueryRow(context.Background(), `SELECT count(*) FROM calendar_feeds WHERE user_id=$1`, uid).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func seedFeed(t *testing.T, h *Handler, uid int64) {
	t.Helper()
	if _, err := h.Pool.Exec(context.Background(),
		`INSERT INTO calendar_feeds (user_id, token_hash) VALUES ($1, decode(md5(random()::text) || md5(random()::text), 'hex'))
		 ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash`, uid); err != nil {
		t.Fatal(err)
	}
}

// A calendar-feed URL is a bearer credential minted by a session. Every path
// that revokes sessions because credentials changed must revoke it too.
func TestCredentialRevocationAlsoRevokesCalendarFeed(t *testing.T) {
	f := newAuthFixture(t)
	const name = "feed-revoke-Integration"
	uid := f.createUser(t, name, "feed-password-1")

	seedFeed(t, f.h, uid)
	if err := f.mgr.RevokeOtherSessions(context.Background(), uid, "keep-this-session"); err != nil {
		t.Fatal(err)
	}
	if feedCount(t, f.h, uid) != 0 {
		t.Fatal("\"sign out other sessions\" left the calendar feed usable")
	}

	seedFeed(t, f.h, uid)
	tx, err := f.h.Pool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.RotateSessionTx(context.Background(), tx, httptest.NewRequest(http.MethodPost, "/api/auth/change-password", nil), uid); err != nil {
		_ = tx.Rollback(context.Background())
		t.Fatal(err)
	}
	if err := tx.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if feedCount(t, f.h, uid) != 0 {
		t.Fatal("own password change left the calendar feed usable")
	}

	seedFeed(t, f.h, uid)
	if rec := putUser(t, f.h, uid, userRequest{Username: name, Email: "feed-revoke@example.com", Role: "editor", Password: "admin-reset-pw-1"}); rec.Code != http.StatusOK {
		t.Fatalf("admin password reset: %d %s", rec.Code, rec.Body.String())
	}
	if feedCount(t, f.h, uid) != 0 {
		t.Fatal("admin password reset left the calendar feed usable")
	}
}

// The environment admin is re-promoted on every start: demoting, renaming or
// deleting it in the app would only last until the next restart.
func TestBootstrapAdminCannotBeDemotedRenamedOrDeleted(t *testing.T) {
	h := testHandler(t)
	h.BootstrapAdminUsername = "Boot-Admin-Probe"
	id := mkUser(t, h, "boot-admin-probe", true)
	mkUser(t, h, "boot-admin-second", true)

	if rec := putUser(t, h, id, userRequest{Username: "boot-admin-probe", Email: "boot-admin-probe@example.com", Role: "editor"}); rec.Code != http.StatusConflict ||
		!strings.Contains(rec.Body.String(), "PARKRR_ADMIN_USERNAME") {
		t.Fatalf("demotion: %d %s", rec.Code, rec.Body.String())
	}
	if rec := putUser(t, h, id, userRequest{Username: "renamed-boot-admin", Email: "boot-admin-probe@example.com", Role: "admin"}); rec.Code != http.StatusConflict {
		t.Fatalf("rename: %d %s", rec.Code, rec.Body.String())
	}
	on := true
	if rec := putUser(t, h, id, userRequest{Username: "boot-admin-probe", Email: "boot-admin-probe@example.com", Role: "admin", Disabled: &on}); rec.Code != http.StatusOK {
		t.Fatalf("locking the bootstrap admin must stay possible: %d %s", rec.Code, rec.Body.String())
	}
	req := httptest.NewRequest(http.MethodDelete, "/api/users/"+strconv.FormatInt(id, 10), nil)
	req.SetPathValue("id", strconv.FormatInt(id, 10))
	rec := httptest.NewRecorder()
	h.DeleteUser(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
}

// An outsider who knows a username can keep the account-wide bucket locked. A
// browser in which the user signed in before keeps its own bucket.
func TestKnownDeviceEscapesTargetedLockout(t *testing.T) {
	f := newAuthFixture(t)
	f.ah.UserLimiter = auth.NewStickyLoginLimiter(2, time.Minute, time.Minute)
	const name, password = "lockout-target-Integration", "correct-horse-battery"
	f.createUser(t, name, password)
	login := func(pw, ip string, cookie *http.Cookie) *httptest.ResponseRecorder {
		body, _ := json.Marshal(loginRequest{Username: name, Password: pw})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = ip + ":40000"
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		f.ah.Login(rec, req)
		return rec
	}
	var last *httptest.ResponseRecorder
	for i := 0; i < 4; i++ {
		last = login("wrong-password", fmt.Sprintf("198.51.100.%d", i+1), nil)
	}
	if last.Code != http.StatusTooManyRequests {
		t.Fatalf("attacker did not reach the account-wide limit: %d", last.Code)
	}
	if rec := login(password, "203.0.113.7", nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("precondition: an unknown browser should share the locked bucket, got %d", rec.Code)
	}
	cookieRec := httptest.NewRecorder()
	f.mgr.SetKnownDevice(cookieRec, httptest.NewRequest(http.MethodPost, "/api/auth/login", nil), name)
	var kd *http.Cookie
	for _, c := range cookieRec.Result().Cookies() {
		if c.Name == auth.KnownDeviceCookie {
			kd = c
		}
	}
	if kd == nil {
		t.Fatal("no known-device cookie issued")
	}
	rec := login(password, "203.0.113.7", kd)
	if rec.Code != http.StatusOK {
		t.Fatalf("known browser locked out by the attacker: %d %s", rec.Code, rec.Body.String())
	}
	reissued := false
	for _, c := range rec.Result().Cookies() {
		reissued = reissued || c.Name == auth.KnownDeviceCookie
	}
	if !reissued {
		t.Error("successful login did not (re)issue the known-device cookie")
	}
}

// The stamped PDF of an accepted contract is the evidence of the acceptance.
func TestAcceptedContractPDFIsRetained(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)
	pdf := []byte("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF")
	rec := uploadAttachment(t, h, "/api/persons/"+pids+"/attachments", pids, "vertrag-angenommen.pdf", pdf)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	var tplID int64
	version := int(time.Now().UnixNano()%1_000_000_000) + 1
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO contract_templates (version, title, body) VALUES ($1, 'Probe', 'Text') RETURNING id`, version).Scan(&tplID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM contract_acceptances WHERE template_id=$1`, tplID)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM contract_templates WHERE id=$1`, tplID)
	})
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO contract_acceptances (person_id, template_id, via, attachment_id) VALUES ($1,$2,'portal',$3)`,
		pid, tplID, created.ID); err != nil {
		t.Fatal(err)
	}
	del := func(u *models.User) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodDelete, "/api/attachments/"+strconv.FormatInt(created.ID, 10), nil)
		req.SetPathValue("id", strconv.FormatInt(created.ID, 10))
		req = req.WithContext(auth.ContextWithUser(req.Context(), u))
		w := httptest.NewRecorder()
		h.DeleteAttachment(w, req)
		return w
	}
	if w := del(&models.User{ID: 1, Username: "editor", Role: models.RoleEditor}); w.Code != http.StatusConflict {
		t.Fatalf("editor deleted the accepted contract: %d %s", w.Code, w.Body.String())
	}
	if w := callJSON(h, h.AnonymizePerson, http.MethodPost, "/api/persons/"+pids+"/anonymize", pids, nil); w.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", w.Code, w.Body.String())
	}
	var kept bool
	if err := h.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM attachments WHERE id=$1)`, created.ID).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if !kept {
		t.Fatal("anonymisation deleted the accepted contract PDF")
	}
	if w := del(&models.User{ID: 1, Username: "admin", Role: models.RoleAdmin, IsAdmin: true}); w.Code != http.StatusOK {
		t.Fatalf("admin delete: %d %s", w.Code, w.Body.String())
	}
	_, _ = h.Pool.Exec(ctx, `DELETE FROM parkrr_control.erasures WHERE person_id=$1`, pid)
}

// Paid periods without an invoice lock amount and period like an invoice does.
func TestRecurringChargeWithPaidPeriodCannotBeRepriced(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	amt := 20.0
	start := firstOfMonthMonthsAgo(3).Format("2006-01-02")
	body, _ := json.Marshal(recurringRequest{Description: "Strom", Amount: &amt, Period: "monthly", StartDate: start})
	req := httptest.NewRequest(http.MethodPost, "/api/persons/"+strconv.FormatInt(pid, 10)+"/recurring", bytes.NewReader(body))
	req.SetPathValue("id", strconv.FormatInt(pid, 10))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.CreateRecurringCharge(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create recurring: %d %s", rec.Code, rec.Body.String())
	}
	var cr struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &cr)
	update := func(amount float64) *httptest.ResponseRecorder {
		ubody, _ := json.Marshal(recurringRequest{Description: "Strom", Amount: &amount, Period: "monthly", StartDate: start})
		ureq := httptest.NewRequest(http.MethodPut, "/api/recurring/"+strconv.FormatInt(cr.ID, 10), bytes.NewReader(ubody))
		ureq.SetPathValue("id", strconv.FormatInt(cr.ID, 10))
		ureq.Header.Set("Content-Type", "application/json")
		urec := httptest.NewRecorder()
		h.UpdateRecurringCharge(urec, ureq)
		return urec
	}
	if w := update(22); w.Code != http.StatusOK {
		t.Fatalf("repricing an unpaid charge must stay possible: %d %s", w.Code, w.Body.String())
	}
	key := firstOfMonthMonthsAgo(3).Format("2006-01")
	pbody, _ := json.Marshal(map[string]any{"period_key": key, "paid": true})
	preq := httptest.NewRequest(http.MethodPost, "/api/recurring/"+strconv.FormatInt(cr.ID, 10)+"/period-paid", bytes.NewReader(pbody))
	preq.SetPathValue("id", strconv.FormatInt(cr.ID, 10))
	preq.Header.Set("Content-Type", "application/json")
	prec := httptest.NewRecorder()
	h.SetRecurringChargePeriodPaid(prec, preq)
	if prec.Code != http.StatusOK {
		t.Fatalf("period-paid: %d %s", prec.Code, prec.Body.String())
	}
	if w := update(25); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "bezahlte Perioden") {
		t.Fatalf("repricing a charge with a paid period: %d %s", w.Code, w.Body.String())
	}
}

// Hall staff may still record a backdated return, but not delete an older pause.
func TestHallStaffCannotDeleteOlderPause(t *testing.T) {
	h := testHandler(t)
	_, vid := pauseFixture(t, h)
	h.Now = func() time.Time { return time.Date(2026, 7, 10, 9, 0, 0, 0, time.UTC) }
	p, code, msg := startPause(t, h, vid, `{"from":"2026-07-10"}`)
	if p == nil {
		t.Fatalf("pause: %d %s", code, msg)
	}
	h.Now = func() time.Time { return time.Date(2026, 7, 20, 9, 0, 0, 0, time.UTC) }
	ret := func(u *models.User, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/vehicle-pauses/x/return", strings.NewReader(body))
		r.SetPathValue("id", strconv.FormatInt(p.ID, 10))
		if u != nil {
			r = r.WithContext(auth.ContextWithUser(r.Context(), u))
		}
		w := httptest.NewRecorder()
		h.ReturnFromPause(w, r)
		return w
	}
	hall := &models.User{ID: 1, Username: "halle", Role: models.RoleHall}
	if w := ret(hall, `{"on":"2026-07-10"}`); w.Code != http.StatusForbidden {
		t.Fatalf("hall staff deleted an older pause: %d %s", w.Code, w.Body.String())
	}
	if w := ret(&models.User{ID: 2, Username: "buero", Role: models.RoleEditor}, `{"on":"2026-07-10"}`); w.Code != http.StatusOK {
		t.Fatalf("editor removing the pause: %d %s", w.Code, w.Body.String())
	}
	// A pause started today may still be taken back by the hall.
	q, code, msg := startPause(t, h, vid, `{"from":"2026-07-20"}`)
	if q == nil {
		t.Fatalf("second pause: %d %s", code, msg)
	}
	p = q
	if w := ret(hall, `{"on":"2026-07-20"}`); w.Code != http.StatusOK {
		t.Fatalf("hall taking back today's pause: %d %s", w.Code, w.Body.String())
	}
}

func TestServiceTypeAmountIsBounded(t *testing.T) {
	h := testHandler(t)
	for _, amount := range []float64{-1, maxMoneyAmount + 1} {
		w := callJSON(h, h.CreateServiceType, http.MethodPost, "/api/services", "",
			map[string]any{"name": "Probe-Leistung-Integration", "default_amount": amount})
		if w.Code != http.StatusBadRequest {
			t.Errorf("default_amount %v: %d %s", amount, w.Code, w.Body.String())
		}
	}
}

func TestBulkCSVExportIsAudited(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	count := func() int {
		var n int
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE action='export' AND entity='csv'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := count()
	req := httptest.NewRequest(http.MethodGet, "/api/export/outstanding", nil)
	req.SetPathValue("entity", "outstanding")
	w := httptest.NewRecorder()
	h.ExportCSV(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("export: %d %s", w.Code, w.Body.String())
	}
	if count() != before+1 {
		t.Fatal("CSV export left no audit entry")
	}
}

// Erasure reaches archived vehicles, is recorded in the restore-proof ledger and
// is re-applied when a restore brings the person back.
func TestErasureCoversArchivedVehiclesAndSurvivesRestore(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)
	vid := mkStoredVehicle(t, h, pid, 30, firstOfMonthMonthsAgo(6).Format("2006-01-02"))
	if _, err := h.Pool.Exec(ctx,
		`UPDATE vehicles SET label='Wohnmobil Probe', license_plate='W-PROBE1', notes='Schlüssel bei Nachbarin', archived=true WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM parkrr_control.erasures WHERE person_id=$1`, pid)
	})
	if w := callJSON(h, h.AnonymizePerson, http.MethodPost, "/api/persons/"+pids+"/anonymize", pids, nil); w.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", w.Code, w.Body.String())
	}
	vehicle := func() (label, plate, notes string) {
		if err := h.Pool.QueryRow(ctx, `SELECT label, license_plate, notes FROM vehicles WHERE id=$1`, vid).Scan(&label, &plate, &notes); err != nil {
			t.Fatal(err)
		}
		return
	}
	if label, plate, notes := vehicle(); label != "Anonymisiert" || plate != "" || notes != "" {
		t.Fatalf("archived vehicle kept identifiers: %q %q %q", label, plate, notes)
	}
	var ledger bool
	if err := h.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM parkrr_control.erasures WHERE person_id=$1)`, pid).Scan(&ledger); err != nil {
		t.Fatal(err)
	}
	if !ledger {
		t.Fatal("erasure not recorded in the ledger")
	}
	// What a restore of an older snapshot does: the person and the plate are back.
	if _, err := h.Pool.Exec(ctx, `UPDATE persons SET anonymized=false, first_name='Wieder', email='wieder@example.com' WHERE id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET license_plate='W-PROBE1' WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	replay, err := h.ReapplyErasures(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if replay.Persons < 1 {
		t.Fatal("no erasure re-applied")
	}
	// A new person never receives an erased person's id again: the sequence is
	// past the ledger, even if the restore had rewound it.
	var next int64
	if err := h.Pool.QueryRow(ctx, `SELECT nextval(pg_get_serial_sequence('persons','id'))`).Scan(&next); err != nil {
		t.Fatal(err)
	}
	if next <= pid {
		t.Fatalf("persons sequence at %d, not past erased id %d", next, pid)
	}
	var anonymized bool
	var first, email string
	if err := h.Pool.QueryRow(ctx, `SELECT anonymized, first_name, email FROM persons WHERE id=$1`, pid).Scan(&anonymized, &first, &email); err != nil {
		t.Fatal(err)
	}
	if !anonymized || first != "Anonymisiert" || email != "" {
		t.Fatalf("person not erased again after restore: %v %q %q", anonymized, first, email)
	}
	if _, plate, _ := vehicle(); plate != "" {
		t.Fatalf("plate back after restore: %q", plate)
	}
}

func TestRestoredQueuedMailIsHeld(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	var id int64
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO mail_outbox (kind, person_id, recipient, subject, body) VALUES ('invoice', $1, 'probe@example.com', 'S', 'B') RETURNING id`,
		pid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM mail_outbox WHERE id=$1`, id) })
	if _, err := h.HoldRestoredMail(ctx); err != nil {
		t.Fatal(err)
	}
	var status, lastErr string
	if err := h.Pool.QueryRow(ctx, `SELECT status, last_error FROM mail_outbox WHERE id=$1`, id).Scan(&status, &lastErr); err != nil {
		t.Fatal(err)
	}
	if status != "failed" || !strings.Contains(lastErr, "Sicherung") || !scalar[bool](t, h, `SELECT needs_review FROM mail_outbox WHERE id=$1`, id) {
		t.Fatalf("restored queued mail not held: %s %q", status, lastErr)
	}
	// Confirmed as arrived, it lets go of its PDF like every delivered mail.
	attempt := scalar[time.Time](t, h, `UPDATE mail_outbox SET attachment='pdf' WHERE id=$1 RETURNING next_attempt_at`, id)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"next_attempt_at":"`+attempt.Format(time.RFC3339Nano)+`"}`))
	req.SetPathValue("id", strconv.FormatInt(id, 10))
	h.ConfirmOutbox(rec, req)
	if rec.Code != http.StatusOK || !scalar[bool](t, h, `SELECT status='sent' AND attachment IS NULL FROM mail_outbox WHERE id=$1`, id) {
		t.Fatalf("confirm a restored mail: %d %s", rec.Code, rec.Body.String())
	}
}

// The manual reminder re-reads the person under a lock and keeps the address out
// of the append-only audit log.
func TestManualReminderLocksPersonAndOmitsAddressFromAudit(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	compliantSeller(t, h)
	pid := createIntegrationPerson(t, h)
	if _, err := h.Pool.Exec(ctx, `UPDATE persons SET email='mahnung-probe@example.com' WHERE id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	chargeFor(t, h, pid, 42.0)
	iv := createInvoice(t, h, pid)
	fake := &captureSender{enabled: true}
	h.Mail = fake
	remind := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/invoices/"+strconv.FormatInt(iv.ID, 10)+"/remind", nil)
		req.SetPathValue("id", strconv.FormatInt(iv.ID, 10))
		w := httptest.NewRecorder()
		h.RemindInvoice(w, req)
		return w
	}
	if w := remind(); w.Code != http.StatusOK {
		t.Fatalf("remind: %d %s", w.Code, w.Body.String())
	}
	var summary string
	if err := h.Pool.QueryRow(ctx,
		`SELECT summary FROM audit_log WHERE action='remind' AND entity='invoice' AND entity_id=$1 ORDER BY id DESC LIMIT 1`, iv.ID).Scan(&summary); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(summary, "@") {
		t.Fatalf("audit summary keeps the address: %q", summary)
	}
	// The flag set after the first, unlocked read is seen under the lock.
	if _, err := h.Pool.Exec(ctx, `UPDATE persons SET anonymized=true WHERE id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	if w := remind(); w.Code != http.StatusConflict {
		t.Fatalf("reminder to an anonymised person: %d %s", w.Code, w.Body.String())
	}
	if fake.calls != 1 {
		t.Fatalf("mail sent to an anonymised person (calls=%d)", fake.calls)
	}
}

// A made-up user name "kd|<name>" fills its own bucket, not the bucket of the
// real account's known browser.
func TestKnownDeviceBucketCannotBeFilledByPrefixedName(t *testing.T) {
	f := newAuthFixture(t)
	f.ah.UserLimiter = auth.NewStickyLoginLimiter(2, time.Minute, time.Minute)
	const name, password = "prefix-target-integration", "correct-horse-battery"
	f.createUser(t, name, password)
	login := func(user, pw, ip string, cookie *http.Cookie) *httptest.ResponseRecorder {
		body, _ := json.Marshal(loginRequest{Username: user, Password: pw})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = ip + ":40000"
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		f.ah.Login(rec, req)
		return rec
	}
	for i := 0; i < 4; i++ {
		login("kd|"+name, "wrong-password", fmt.Sprintf("198.51.100.%d", 20+i), nil)
	}
	cookieRec := httptest.NewRecorder()
	f.mgr.SetKnownDevice(cookieRec, httptest.NewRequest(http.MethodPost, "/api/auth/login", nil), name)
	var kd *http.Cookie
	for _, c := range cookieRec.Result().Cookies() {
		if c.Name == auth.KnownDeviceCookie {
			kd = c
		}
	}
	if rec := login(name, password, "203.0.113.9", kd); rec.Code != http.StatusOK {
		t.Fatalf("known browser locked out through the kd| name: %d %s", rec.Code, rec.Body.String())
	}
	if got := accountThrottleKey("KD|Anna", false); got != "u|kd|anna" {
		t.Fatalf("prefixed name not escaped: %q", got)
	}
	if accountThrottleKey("anna", false) != "anna" || accountThrottleKey("anna", true) != "kd|anna" {
		t.Fatal("ordinary or known-device key changed")
	}
}

// Deleting a person would cascade the accepted contract PDF away.
func TestDeletePersonKeepsAcceptedContract(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)
	pdf := []byte("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF")
	rec := uploadAttachment(t, h, "/api/persons/"+pids+"/attachments", pids, "vertrag-angenommen.pdf", pdf)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	var tplID int64
	version := int(time.Now().UnixNano()%1_000_000_000) + 1
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO contract_templates (version, title, body) VALUES ($1, 'Probe', 'Text') RETURNING id`, version).Scan(&tplID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM contract_acceptances WHERE template_id=$1`, tplID)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM contract_templates WHERE id=$1`, tplID)
	})
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO contract_acceptances (person_id, template_id, via, attachment_id) VALUES ($1,$2,'portal',$3)`,
		pid, tplID, created.ID); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodDelete, "/api/persons/"+pids, nil)
	req.SetPathValue("id", pids)
	w := httptest.NewRecorder()
	h.DeletePerson(w, req)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "anonymisieren") {
		t.Fatalf("person with accepted contract deleted: %d %s", w.Code, w.Body.String())
	}
	var kept bool
	if err := h.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM attachments WHERE id=$1)`, created.ID).Scan(&kept); err != nil || !kept {
		t.Fatalf("contract PDF gone: %v %v", kept, err)
	}
}

// End-date edits may add new periods but not reprice a settled one.
func TestEndDateRepricesPaidPeriod(t *testing.T) {
	d := func(s string) *time.Time {
		v, err := time.Parse("2006-01-02", s)
		if err != nil {
			t.Fatal(err)
		}
		return &v
	}
	paid := []string{"2026-08", "2026-09"}
	cases := []struct {
		name         string
		oldEnd, newE *time.Time
		want         bool
	}{
		{"lengthen paid partial period", d("2026-09-15"), d("2026-09-30"), true},
		{"open a paid partial period", d("2026-09-15"), nil, true},
		{"cut into a paid period", d("2026-09-30"), d("2026-09-20"), true},
		{"drop a paid period", d("2026-09-30"), d("2026-08-31"), true},
		{"extend past a fully paid period", d("2026-09-30"), d("2026-12-31"), false},
		{"open-ended after a full paid period", d("2026-09-30"), nil, false},
		{"unchanged", d("2026-09-15"), d("2026-09-15"), false},
	}
	for _, c := range cases {
		if got := endDateRepricesPaidPeriod(c.oldEnd, c.newE, "monthly", paid); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
	if endDateRepricesPaidPeriod(d("2026-09-15"), d("2026-09-30"), "monthly", nil) {
		t.Error("no paid period, still refused")
	}
}

// A vehicle archived after its owner's erasure loses its identifiers too.
func TestVehicleArchivedAfterErasureIsScrubbed(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)
	vid := mkStoredVehicle(t, h, pid, 30, firstOfMonthMonthsAgo(6).Format("2006-01-02"))
	if _, err := h.Pool.Exec(ctx,
		`UPDATE vehicles SET label='Wohnwagen Spät', license_plate='W-LATE1', notes='Plane links' WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM parkrr_control.erasures WHERE person_id=$1`, pid)
	})
	if w := callJSON(h, h.AnonymizePerson, http.MethodPost, "/api/persons/"+pids+"/anonymize", pids, nil); w.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", w.Code, w.Body.String())
	}
	var plate string
	if err := h.Pool.QueryRow(ctx, `SELECT license_plate FROM vehicles WHERE id=$1`, vid).Scan(&plate); err != nil {
		t.Fatal(err)
	}
	if plate != "W-LATE1" {
		t.Fatalf("active vehicle lost its plate: %q", plate)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET archived=true WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	var label, notes string
	if err := h.Pool.QueryRow(ctx, `SELECT label, license_plate, notes FROM vehicles WHERE id=$1`, vid).Scan(&label, &plate, &notes); err != nil {
		t.Fatal(err)
	}
	if label != "Anonymisiert" || plate != "" || notes != "" {
		t.Fatalf("vehicle archived after the erasure kept identifiers: %q %q %q", label, plate, notes)
	}
}

// A feed request whose session was revoked meanwhile cannot recreate the feed.
func TestCalendarFeedCreateNeedsLiveSession(t *testing.T) {
	f := newAuthFixture(t)
	uid := f.createUser(t, "feed-session-integration", "feed-password-2")
	req := httptest.NewRequest(http.MethodPost, "/api/calendar/feed", nil)
	req.AddCookie(&http.Cookie{Name: auth.SessionCookie, Value: "revoked-session-token"})
	req = req.WithContext(auth.ContextWithUser(req.Context(), &models.User{ID: uid, Username: "feed-session-integration", Role: models.RoleEditor}))
	w := httptest.NewRecorder()
	f.h.CalendarFeedCreate(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("feed created for an ended session: %d %s", w.Code, w.Body.String())
	}
	if feedCount(t, f.h, uid) != 0 {
		t.Fatal("feed row written for an ended session")
	}
}

// A backup download is audited by what was served: a conditional GET that still
// receives the archive is recorded, a HEAD or a 304 is not.
func TestBackupDownloadAuditFollowsServedResponse(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	h.BackupDir = t.TempDir()
	name := fmt.Sprintf("parkrr-audit-probe-%d.dump.enc", time.Now().UnixNano())
	if err := os.WriteFile(filepath.Join(h.BackupDir, name), []byte("archive"), 0o600); err != nil {
		t.Fatal(err)
	}
	modTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(filepath.Join(h.BackupDir, name), modTime, modTime); err != nil {
		t.Fatal(err)
	}
	count := func() int {
		var n int
		if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE action='export' AND entity='backup' AND summary LIKE '%'||$1`, name).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	get := func(method string, header map[string]string) int {
		req := httptest.NewRequest(method, "/api/backup/files/"+name, nil)
		req.SetPathValue("name", name)
		for k, v := range header {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.BackupDownloadFile(w, req)
		return w.Code
	}
	if code := get(http.MethodHead, nil); code != http.StatusOK || count() != 0 {
		t.Fatalf("HEAD: %d, entries %d", code, count())
	}
	if code := get(http.MethodGet, map[string]string{"If-Modified-Since": modTime.Format(http.TimeFormat)}); code != http.StatusNotModified || count() != 0 {
		t.Fatalf("304: %d, entries %d", code, count())
	}
	if code := get(http.MethodGet, map[string]string{"If-Modified-Since": "Thu, 01 Jan 1970 00:00:00 GMT"}); code != http.StatusOK || count() != 1 {
		t.Fatalf("conditional GET that served the archive: %d, entries %d", code, count())
	}
}

// The scrub trigger waits for an anonymisation that is still in flight instead
// of reading the old value and leaving the plate on the archived vehicle.
func TestArchiveWaitsForConcurrentAnonymization(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	pid := createIntegrationPerson(t, h)
	vid := mkStoredVehicle(t, h, pid, 30, firstOfMonthMonthsAgo(6).Format("2006-01-02"))
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET license_plate='W-RACE1' WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	anon, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = anon.Rollback(ctx) }()
	if _, err := anon.Exec(ctx, `UPDATE persons SET anonymized=true WHERE id=$1`, pid); err != nil {
		t.Fatal(err)
	}
	archiver, err := h.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer archiver.Release()
	var archiverPID int32
	if err := archiver.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&archiverPID); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := archiver.Exec(ctx, `UPDATE vehicles SET archived=true WHERE id=$1`, vid)
		done <- err
	}()
	// The archive must be seen blocked on a lock while the anonymisation is
	// uncommitted; finishing first, or never blocking, fails the test. The watch
	// runs on its own connection (anon and archiver may hold the whole pool) and
	// under a deadline.
	watchCtx, watchCancel := context.WithTimeout(ctx, 10*time.Second)
	defer watchCancel()
	watch, err := pgx.ConnectConfig(watchCtx, h.Pool.Config().ConnConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = watch.Close(context.Background()) }()
	blocked := false
	for !blocked && watchCtx.Err() == nil {
		select {
		case err := <-done:
			t.Fatalf("archive did not wait for the anonymisation (err %v)", err)
		case <-time.After(50 * time.Millisecond):
		}
		if err := watch.QueryRow(watchCtx,
			`SELECT COALESCE(wait_event_type = 'Lock', false) FROM pg_stat_activity WHERE pid=$1`, archiverPID).Scan(&blocked); err != nil && watchCtx.Err() == nil {
			t.Fatal(err)
		}
	}
	if !blocked {
		t.Fatal("archive never waited on the anonymisation's lock")
	}
	if err := anon.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var plate string
	if err := h.Pool.QueryRow(ctx, `SELECT license_plate FROM vehicles WHERE id=$1`, vid).Scan(&plate); err != nil {
		t.Fatal(err)
	}
	if plate != "" {
		t.Fatalf("archived vehicle kept its plate after a concurrent anonymisation: %q", plate)
	}
}

// A failed delivery attempt does not turn a known address into "no e-mail".
func TestPortalLinkKeepsKnownAddressOnDatabaseError(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	sent, email := h.sendPortalLink(ctx, 1, 1, "", "https://example.invalid/#/portal/x", time.Now(), "known@example.com")
	if sent || email != "known@example.com" {
		t.Fatalf("got sent=%v email=%q", sent, email)
	}
}
