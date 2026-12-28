package handlers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

// The indexation locks the tariffs it changes in id order and then the vehicles on them.
// Whoever reads a price from a tariff waits for it before it holds a vehicle or a later
// tariff: the other way round each would wait for the other, and one of them fail.
func TestTariffsAreLockedBeforeVehicles(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	for _, c := range []struct {
		name string
		run  func(t *testing.T, pid, vid, cat, later int64) int
	}{
		{"vehicle edited", func(t *testing.T, pid, vid, cat, _ int64) int {
			rec := callJSONRaw(h, h.UpdateVehicle, http.MethodPut, "/", idStr(vid), `{"person_id":`+idStr(pid)+`,"category_id":`+idStr(cat)+
				`,"label":"Neu","billing_period":"monthly","start_date":"2025-11-01","status":"stored"}`)
			if rec.Code != http.StatusOK {
				t.Log(rec.Body.String())
			}
			return rec.Code
		}},
		{"vehicle gets another tariff in an agreement", func(t *testing.T, pid, vid, _, later int64) int {
			err := h.saveAgreement(httptest.NewRequest(http.MethodPost, "/", nil).WithContext(ctx), 0, pid,
				models.FlatRatePeriod{Amount: 60, Period: "monthly", StartDate: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}, nil,
				[]editVehicleReq{{ID: vid, CategoryID: later, Label: "Neu"}})
			if err != nil {
				t.Log(err)
				return http.StatusInternalServerError
			}
			return http.StatusOK
		}},
		{"agreement with new vehicles", func(t *testing.T, pid, _, cat, later int64) int {
			err := h.saveAgreement(httptest.NewRequest(http.MethodPost, "/", nil).WithContext(ctx), 0, pid,
				models.FlatRatePeriod{Amount: 60, Period: "monthly", StartDate: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)},
				[]newVehicleReq{{CategoryID: later, Label: "Neu"}, {CategoryID: cat, Label: "Zweites"}}, nil)
			if err != nil {
				t.Log(err)
				return http.StatusInternalServerError
			}
			return http.StatusOK
		}},
		{"vehicles imported", func(t *testing.T, pid, _, cat, later int64) int {
			var email, first, second string
			if err := h.Pool.QueryRow(ctx, `UPDATE persons SET email='reihenfolge-'||id||'@example.test' WHERE id=$1
				RETURNING email, (SELECT name FROM categories WHERE id=$2), (SELECT name FROM categories WHERE id=$3)`, pid, later, cat).Scan(&email, &first, &second); err != nil {
				t.Error(err)
				return 0
			}
			rec := httptest.NewRecorder()
			h.ImportVehicles(rec, csvUpload(t, "email;kategorie;beginn;bezeichnung\n"+
				email+";"+first+";01.12.2025;Neu\n"+email+";"+second+";01.12.2025;Zweites\n"))
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"imported":2`) {
				t.Log(rec.Body.String())
				return http.StatusInternalServerError
			}
			return rec.Code
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			pid, vid, cat := seasonFixture(t, h, "")
			_, _, later := seasonFixture(t, h, "")
			// Only a booking without a price of its own takes it from the tariff.
			if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET rate=0, cost_override=NULL WHERE id=$1`, vid); err != nil {
				t.Fatal(err)
			}
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			var backend int
			if err := tx.QueryRow(ctx, `SELECT pg_backend_pid() FROM categories WHERE id=$1 FOR NO KEY UPDATE`, cat).Scan(&backend); err != nil {
				t.Fatal(err)
			}
			code := make(chan int, 1)
			go func() { code <- c.run(t, pid, vid, cat, later) }()
			waitBlockedBy(t, h, backend)
			if _, err := tx.Exec(ctx, `SELECT 1 FROM vehicles WHERE id=$1 FOR SHARE NOWAIT`, vid); err != nil {
				t.Errorf("holds the vehicle while it waits for the tariff: %v", err)
			} else if _, err := tx.Exec(ctx, `SELECT 1 FROM categories WHERE id=$1 FOR NO KEY UPDATE NOWAIT`, later); err != nil {
				t.Errorf("holds a later tariff while it waits for an earlier one: %v", err)
			}
			if err := tx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if got := <-code; got != http.StatusOK {
				t.Fatalf("answer: %d", got)
			}
		})
	}
}
