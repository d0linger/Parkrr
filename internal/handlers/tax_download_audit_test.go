//go:build integration

package handlers

import (
	"net/http"
	"testing"
)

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
		"receipt": {h.GetTaxReceipt, "/api/tax/receipts/x", idText(receipt)},
	} {
		const q = `SELECT count(*) FROM audit_log WHERE action='export' AND entity='tax_export'`
		before := scalar[int](t, h, q)
		if rec := callJSON(h, c.run, http.MethodGet, c.path, c.id, nil); rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", name, rec.Code, rec.Body.String())
		}
		if got := scalar[int](t, h, q) - before; got != 1 {
			t.Errorf("%s: %d audit entries, want 1", name, got)
		}
	}
}
