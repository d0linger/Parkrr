//go:build integration

package handlers

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// cutResponse is a client that is gone.
type cutResponse struct{ http.ResponseWriter }

func (cutResponse) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestTaxDownloadsAreAudited(t *testing.T) {
	h := testHandler(t)
	f := createTaxExportSnapshotFixture(t, h)
	receipt := scalar[int64](t, h, `SELECT id FROM tax_expense_receipts WHERE expense_id=$1`, f.expenseID)
	for name, c := range map[string]struct {
		run      http.HandlerFunc
		path, id string
	}{
		"package": {h.TaxYearPackage, "/api/tax/package?year=2090", ""},
		"pdf":     {h.TaxYearPDF, "/api/tax/pdf?year=2090", ""},
		"csv":     {h.TaxYearCSV, "/api/tax/csv?year=2090", ""},
		"receipt": {h.GetTaxReceipt, "/api/tax/receipts/x", idText(receipt)},
	} {
		const q = `SELECT count(*) FROM audit_log WHERE action='export' AND entity IN ('tax_export', 'csv')`
		before := scalar[int](t, h, q)
		if rec := callJSON(h, c.run, http.MethodGet, c.path, c.id, nil); rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", name, rec.Code, rec.Body.String())
		}
		if got := scalar[int](t, h, q) - before; got != 1 {
			t.Errorf("%s: %d audit entries, want 1", name, got)
		}
		// A transfer that breaks off is recorded as such.
		r := httptest.NewRequest(http.MethodGet, c.path, nil)
		r.SetPathValue("id", c.id)
		r.SetPathValue("entity", "vehicles")
		c.run(&cutResponse{ResponseWriter: httptest.NewRecorder()}, r)
		if got := scalar[string](t, h, `SELECT summary FROM audit_log WHERE action='export' ORDER BY id DESC LIMIT 1`); !strings.HasSuffix(got, ", Übertragung unvollständig") {
			t.Errorf("%s: cut off, but recorded as %q", name, got)
		}
	}
}
