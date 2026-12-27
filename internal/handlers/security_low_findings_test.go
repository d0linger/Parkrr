package handlers

import (
	"context"
	"encoding/json"
	"mime"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Saving a user's form while a colleague locks the account must not unlock it.
func TestSavingAUserKeepsAConcurrentLock(t *testing.T) {
	f := newAuthFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	id := f.createUser(t, "lock-race-Integration", "some-password-9")
	tx, err := f.h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `UPDATE users SET disabled=true WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- callJSON(f.h, f.h.UpdateUser, http.MethodPut, "/api/users/x", idText(id), map[string]any{"username": "lock-race-Integration", "role": "editor", "email": "neu@example.com"})
	}()
	waitForLockWait(ctx, t, f.h, `%users%`)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if rec := <-done; rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	if !scalar[bool](t, f.h, `SELECT disabled FROM users WHERE id=$1`, id) {
		t.Fatal("saving the form unlocked the account")
	}
}

func TestTwoFactorAuditShowsTheChange(t *testing.T) {
	f := newAuthFixture(t)
	id := f.createUser(t, "audit-2fa-Integration", "some-password-9")
	mustExec(t, f.h, `UPDATE users SET totp_enabled=true WHERE id=$1`, id)
	if rec := callJSON(f.h, f.h.ResetUserTOTP, http.MethodPost, "/api/users/x/reset-2fa", idText(id), nil); rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	got := scalar[string](t, f.h, `SELECT changes::text FROM audit_log WHERE entity='user' AND entity_id=$1 ORDER BY id DESC LIMIT 1`, id)
	var changes map[string]struct{ Old, New any }
	if err := json.Unmarshal([]byte(got), &changes); err != nil || changes["two_factor_active"].Old != true || changes["two_factor_active"].New != false {
		t.Fatalf("audit entry: %s", got)
	}
}

// 1e1000000 is a valid number whose exact value has a million digits.
func TestHugeNumbersInAPlanStaySmall(t *testing.T) {
	doc := []byte(`{"x":[` + strings.TrimSuffix(strings.Repeat("1e1000000,", 2000), ",") + `]}`)
	start := time.Now()
	if !sameJSONDocument(doc, doc) || sameJSONDocument(doc, []byte(`{"x":[1]}`)) {
		t.Error("wrong comparison")
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("took %v", d)
	}
	for _, same := range [][2]string{{`1.50`, `15e-1`}, {`100`, `1E+2`}, {`0.1`, `1e-01`}, {`1`, `1e000`}, {`100`, `1e+0002`}} {
		if !sameJSONDocument([]byte(same[0]), []byte(same[1])) {
			t.Errorf("%s and %s are the same number", same[0], same[1])
		}
	}
}

func TestDownloadsKeepUmlauts(t *testing.T) {
	const name = `Vertrag Müller & Söhne "2026" 50%.pdf`
	_, params, err := mime.ParseMediaType(attachmentAs(name))
	if err != nil || params["filename"] != name {
		t.Fatalf("%q, %v", params["filename"], err)
	}
}

// The trail names what this save replaced, not what was there before a colleague's save.
func TestPersonAuditShowsTheReplacedValues(t *testing.T) {
	h := testHandler(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	id := createIntegrationPerson(t, h)
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `UPDATE persons SET phone='colleague' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- callJSON(h, h.UpdatePerson, http.MethodPut, "/api/persons/x", idText(id), map[string]any{"first_name": "Pay", "last_name": "Integration", "phone": "mine"})
	}()
	waitForLockWait(ctx, t, h, `%persons%`)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if rec := <-done; rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	got := scalar[string](t, h, `SELECT changes::text FROM audit_log WHERE entity='person' AND entity_id=$1 ORDER BY id DESC LIMIT 1`, id)
	var changes map[string]struct{ Old, New any }
	if err := json.Unmarshal([]byte(got), &changes); err != nil || changes["phone"].Old != "colleague" || changes["phone"].New != "mine" {
		t.Fatalf("audit entry: %s", got)
	}
}
