package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

// TestListCategoriesCountsActiveVehicles: the tariff list says how many vehicles are
// currently booked on each tariff — reserved and stored, never collected, cancelled
// or archived ones.
func TestListCategoriesCountsActiveVehicles(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	var pid, catID int64
	must(h.Pool.QueryRow(ctx, `INSERT INTO persons (first_name, last_name) VALUES ('Tarif', 'Integration') RETURNING id`).Scan(&pid))
	must(h.Pool.QueryRow(ctx, `INSERT INTO categories (name, default_monthly_cost, default_yearly_cost) VALUES ($1, 30, 300) RETURNING id`,
		fmt.Sprintf("Count-%d", time.Now().UnixNano())).Scan(&catID))
	t.Cleanup(func() {
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM vehicles WHERE person_id=$1`, pid)
		_, _ = h.Pool.Exec(context.Background(), `DELETE FROM categories WHERE id=$1`, catID)
	})
	for _, row := range []struct {
		status   string
		archived bool
	}{{"stored", false}, {"reserved", false}, {"collected", false}, {"cancelled", false}, {"stored", true}} {
		end := "NULL"
		if row.status == "collected" || row.status == "cancelled" {
			end = "CURRENT_DATE - 1"
		}
		if _, err := h.Pool.Exec(ctx,
			`INSERT INTO vehicles (person_id, category_id, rate, billing_period, start_date, end_date, status, archived)
			 VALUES ($1, $2, 30, 'monthly', CURRENT_DATE - 60, `+end+`, $3, $4)`, pid, catID, row.status, row.archived); err != nil {
			t.Fatalf("vehicle %s: %v", row.status, err)
		}
	}

	w := httptest.NewRecorder()
	h.ListCategories(w, httptest.NewRequest(http.MethodGet, "/api/categories", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var cats []models.Category
	if err := json.Unmarshal(w.Body.Bytes(), &cats); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, c := range cats {
		if c.ID == catID {
			if c.ActiveVehicles != 2 {
				t.Fatalf("active_vehicles = %d, want 2 (one stored, one reserved)", c.ActiveVehicles)
			}
			return
		}
	}
	t.Fatalf("category %d missing from the list", catID)
}
