package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

func TestFactorResetRequiresAnotherPasskeyCapableAdmin(t *testing.T) {
	h := testHandler(t)
	h.PasskeyOnly = true
	ctx := t.Context()
	addAdmin := func(name string) int64 {
		t.Helper()
		var id int64
		err := h.Pool.QueryRow(ctx, `INSERT INTO users(username,email,password_hash,role,is_admin)
			VALUES ($1,$1 || '@example.invalid','fixture','admin',true) RETURNING id`, name).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM users WHERE id=$1`, id) })
		return id
	}
	addKey := func(id int64) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `INSERT INTO webauthn_credentials(user_id,credential_id,public_key,name)
			VALUES ($1,$2,$2,'test key')`, id, []byte(strconv.FormatInt(id, 10))); err != nil {
			t.Fatal(err)
		}
	}
	id := addAdmin("factor-test-admin-a")
	addKey(id)
	reset := func(want int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.SetPathValue("id", strconv.FormatInt(id, 10))
		w := httptest.NewRecorder()
		h.ResetUserTOTP(w, r)
		if w.Code != want {
			t.Fatalf("reset returned %d, want %d", w.Code, want)
		}
	}
	reset(http.StatusConflict)
	other := addAdmin("factor-test-admin-b")
	reset(http.StatusConflict)
	addKey(other)
	reset(http.StatusOK)
}
