package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The ledger keeps an expense, its reversal and its receipt when the account that entered
// them is deleted. Only the reference to that account may go.
func TestDeletingTheAuthorKeepsTheTaxLedger(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	uid, other := mkUser(t, h, "tax-author", false), mkUser(t, h, "tax-other", false)
	var property, expense, receipt int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO tax_properties(name) VALUES('Autor') RETURNING id`).Scan(&property); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, q := range []string{
			`DELETE FROM tax_expense_receipts WHERE expense_id IN (SELECT id FROM tax_expenses WHERE tax_property_id=$1)`,
			`DELETE FROM tax_expenses WHERE tax_property_id=$1`, `DELETE FROM tax_properties WHERE id=$1`,
		} {
			if err := purgeExec(context.Background(), h.Pool, q, property); err != nil {
				t.Error(err)
			}
		}
	})
	if err := h.Pool.QueryRow(ctx, `INSERT INTO tax_expenses(tax_property_id,category_id,paid_on,amount,description,created_by)
		SELECT $1,id,'2090-05-01',20,'Dach',$2 FROM tax_expense_categories WHERE key='maintenance' RETURNING id`, property, uid).Scan(&expense); err != nil {
		t.Fatal(err)
	}
	if err := h.Pool.QueryRow(ctx, `INSERT INTO tax_expense_receipts(expense_id,filename,content_type,byte_size,sha256,data,created_by)
		VALUES($1,'r.pdf','application/pdf',3,'x','abc',$2) RETURNING id`, expense, uid).Scan(&receipt); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`UPDATE tax_expenses SET amount=21 WHERE id=$1`,
		`UPDATE tax_expenses SET amount=21, created_by=NULL WHERE id=$1`,
		`UPDATE tax_expenses SET created_by=NULL WHERE id=$1`, // the account still exists
		`UPDATE tax_expenses SET created_by=` + strconv.FormatInt(other, 10) + ` WHERE id=$1`,
		`DELETE FROM tax_expenses WHERE id=$1`,
	} {
		if _, err := h.Pool.Exec(ctx, q, expense); err == nil {
			t.Fatalf("the ledger accepted %s", q)
		}
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE tax_expense_receipts SET data='xyz', created_by=NULL WHERE id=$1`, receipt); err == nil {
		t.Fatal("a receipt was replaced")
	}
	if rec := callJSON(h, h.DeleteUser, http.MethodDelete, "/api/users/x", strconv.FormatInt(uid, 10), nil); rec.Code != http.StatusOK {
		t.Fatalf("delete user: %d %s", rec.Code, rec.Body.String())
	}
	var intact bool
	if err := h.Pool.QueryRow(ctx, `SELECT e.amount=20 AND e.created_by IS NULL AND r.data='abc' AND r.created_by IS NULL
		FROM tax_expenses e JOIN tax_expense_receipts r ON r.expense_id=e.id WHERE e.id=$1`, expense).Scan(&intact); err != nil || !intact {
		t.Fatalf("ledger after deleting the author: intact=%v err=%v", intact, err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE tax_expenses SET created_by=$2 WHERE id=$1`, expense, other); err == nil {
		t.Fatal("a cleared author was replaced")
	}
}

// deadlineRecorder notes the write deadline a handler asks the server for.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadline time.Time
}

func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error { d.deadline = t; return nil }

func TestSlowAnswersOutliveTheGeneralWriteTimeout(t *testing.T) {
	h := testHandler(t)
	h.BackupKey, h.BackupDir = "test-key", t.TempDir()
	h.DatabaseURL = "postgres://nobody@127.0.0.1:1/none"
	for name, c := range map[string]struct {
		run  http.HandlerFunc
		path string
		min  time.Duration
	}{
		"tax package": {h.TaxYearPackage, "/api/tax/year/package?year=2090", 4 * time.Minute},
		"backup now":  {h.RunScheduledBackup, "/api/backup/run", 30 * time.Minute},
	} {
		w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		start := time.Now()
		c.run(w, httptest.NewRequest(http.MethodPost, c.path, nil))
		if w.deadline.Sub(start) < c.min {
			t.Errorf("%s: write deadline %v after the start, want at least %v", name, w.deadline.Sub(start), c.min)
		}
	}
}

func TestAnonymizeClearsTheMailQueueTraces(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	pid, iv := mailInvoiceFixture(t, h, "weg@example.com")
	h.Mail = &attachSender{}
	_, id, err := h.queueInvoiceMail(ctx, iv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE mail_outbox SET status='failed', subject='Rechnung für Eva Muster',
		last_error='550 5.1.1 <Weg@example.com>: unknown user' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if rec := callJSON(h, h.AnonymizePerson, http.MethodPost, "/api/persons/x/anonymize", strconv.FormatInt(pid, 10), nil); rec.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", rec.Code, rec.Body.String())
	}
	var subject, lastError string
	if err := h.Pool.QueryRow(ctx, `SELECT subject, last_error FROM mail_outbox WHERE id=$1`, id).Scan(&subject, &lastError); err != nil {
		t.Fatal(err)
	}
	if subject != "anonymisiert" || strings.Contains(strings.ToLower(lastError), "weg@example.com") || !strings.Contains(lastError, "550 5.1.1") {
		t.Fatalf("queue after anonymize: subject %q, error %q", subject, lastError)
	}
}
