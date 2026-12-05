package handlers

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
)

func TestCustomerErasureWaitlistAndAuditAtomicity(t *testing.T) {
	for _, action := range []string{"anonymize", "delete"} {
		t.Run(action, func(t *testing.T) {
			h := testHandler(t)
			ctx := t.Context()
			a, b := createIntegrationPerson(t, h), createIntegrationPerson(t, h)
			purgePersonByID(t, h, a)
			id := strconv.FormatInt(a, 10)
			const shared = "shared-lifecycle@example.invalid"
			if _, err := h.Pool.Exec(ctx, `UPDATE persons SET first_name='ErasureFirst', last_name='ErasureLast', email=$1 WHERE id=$2`, shared, a); err != nil {
				t.Fatal(err)
			}
			var ids []int64
			for _, owner := range []any{a, b, nil} {
				var row int64
				if err := h.Pool.QueryRow(ctx, `INSERT INTO waitlist (name,email,phone,note,consent,status,person_id)
					VALUES ('ErasureFirst ErasureLast',$1,'012345','private',true,'uebernommen',$2) RETURNING id`, shared, owner).Scan(&row); err != nil {
					t.Fatal(err)
				}
				ids = append(ids, row)
			}
			t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM waitlist WHERE id=ANY($1)`, ids) })

			erase := func() int {
				if action == "delete" {
					return callJSON(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", id, nil).Code
				}
				return anonymize(t, h, a).Code
			}
			// A constraint specific to this synthetic customer rejects only its erasure event.
			constraint := "test_erasure_audit_" + id
			if _, err := h.Pool.Exec(ctx, `ALTER TABLE audit_log ADD CONSTRAINT `+constraint+
				` CHECK (NOT (entity='person' AND entity_id=`+id+` AND action IN ('anonymize','delete'))) NOT VALID`); err != nil {
				t.Fatal(err)
			}
			drop := `ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS ` + constraint
			t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), drop) })
			if code := erase(); code != http.StatusInternalServerError {
				t.Fatalf("audit rejection returned %d", code)
			}
			var intact bool
			if err := h.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM persons WHERE id=$1 AND NOT anonymized AND email=$2)
				AND EXISTS(SELECT 1 FROM waitlist WHERE person_id=$1)`, a, shared).Scan(&intact); err != nil || !intact {
				t.Fatalf("failed erasure changed customer or waitlist: intact=%t err=%v", intact, err)
			}
			if _, err := h.Pool.Exec(ctx, drop); err != nil {
				t.Fatal(err)
			}
			if code := erase(); code != http.StatusOK {
				t.Fatalf("erasure returned %d", code)
			}
			var remaining []int64
			if err := h.Pool.QueryRow(ctx, `SELECT array_agg(id ORDER BY id) FROM waitlist WHERE id=ANY($1)`, ids).Scan(&remaining); err != nil ||
				len(remaining) != 2 || remaining[0] != ids[1] || remaining[1] != ids[2] {
				t.Fatalf("unexpected waitlist IDs after erasure: %v, %v", remaining, err)
			}
			var evidence string
			var n int
			if err := h.Pool.QueryRow(ctx, `SELECT count(*), coalesce(string_agg(summary||coalesce(changes::text,''),''),'') FROM audit_log
				WHERE entity='person' AND entity_id=$1 AND action=$2`, a, action).Scan(&n, &evidence); err != nil || n != 1 {
				t.Fatalf("erasure events=%d err=%v", n, err)
			}
			for _, private := range []string{"ErasureFirst", "ErasureLast", shared} {
				if strings.Contains(evidence, private) {
					t.Fatalf("private field in erasure event: %s", evidence)
				}
			}
		})
	}
}

func TestWaitlistMigrationOnlyRemovesAttributableErasedCustomers(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `CREATE TEMP TABLE persons(id bigint, anonymized boolean);
		CREATE TEMP TABLE waitlist(id bigint, person_id bigint);
		INSERT INTO persons VALUES (1,true),(2,false);
		INSERT INTO waitlist VALUES (11,1),(12,2),(13,NULL)`); err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile("../database/migrations/093_erase_converted_waitlist.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, string(migration)); err != nil {
		t.Fatal(err)
	}
	var kept []int64
	if err := tx.QueryRow(ctx, `SELECT array_agg(id ORDER BY id) FROM waitlist`).Scan(&kept); err != nil ||
		len(kept) != 2 || kept[0] != 12 || kept[1] != 13 {
		t.Fatalf("migration kept %v: %v", kept, err)
	}
}

func TestProtectedVehiclesSurviveAgreementCleanup(t *testing.T) {
	for _, reason := range []string{"payment", "previous owner", "legacy attachment"} {
		t.Run(reason, func(t *testing.T) {
			h := testHandler(t)
			ctx := t.Context()
			owner, vehicle, cat := seasonFixture(t, h, "")
			secondOwner := createIntegrationPerson(t, h)
			agreement := mkAgreement(t, h, owner, 50, "monthly", "2026-01-01")
			var second int64
			if err := h.Pool.QueryRow(ctx, `INSERT INTO vehicles(person_id,category_id,label,billing_period,rate,start_date,status)
				VALUES($1,$2,'second','monthly',40,'2025-11-01','stored') RETURNING id`, owner, cat).Scan(&second); err != nil {
				t.Fatal(err)
			}
			if _, err := h.Pool.Exec(ctx, `INSERT INTO flat_rate_period_vehicles (period_id,vehicle_id) VALUES ($1,$2),($1,$3)`, agreement, vehicle, second); err != nil {
				t.Fatal(err)
			}
			switch reason {
			case "payment":
				_, err := h.Pool.Exec(ctx, `WITH p AS (INSERT INTO payments(person_id,amount) VALUES($1,10) RETURNING id)
					INSERT INTO payment_allocations(payment_id,kind,ref_id,amount) SELECT id,'vehicle',$2,10 FROM p`, owner, second)
				if err != nil {
					t.Fatal(err)
				}
			default:
				attachmentOwner := owner
				if reason == "previous owner" {
					attachmentOwner = secondOwner
				}
				if _, err := h.Pool.Exec(ctx, `INSERT INTO attachments(vehicle_id,owner_person_id,filename,content_type,byte_size,data,created_at)
					VALUES ($1,$2,'protected','text/plain',1,'x',CASE WHEN $3 THEN '2000-01-01'::timestamptz ELSE now() END)`, second, attachmentOwner, reason == "legacy attachment"); err != nil {
					t.Fatal(err)
				}
			}
			direct := callJSON(h, h.DeleteVehicle, http.MethodDelete, "/api/vehicles/x", strconv.FormatInt(second, 10), nil)
			if direct.Code != http.StatusConflict {
				t.Fatalf("vehicle deletion returned %d: %s", direct.Code, direct.Body.String())
			}
			bulk := callJSON(h, h.DeleteAgreement, http.MethodDelete, "/api/agreements/x?delete_vehicles=true", strconv.FormatInt(agreement, 10), nil)
			if bulk.Code != http.StatusConflict {
				t.Fatalf("agreement deletion returned %d: %s", bulk.Code, bulk.Body.String())
			}
			var n int
			if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM vehicles v JOIN flat_rate_period_vehicles pv ON pv.vehicle_id=v.id WHERE pv.period_id=$1`, agreement).Scan(&n); err != nil || n != 2 {
				t.Fatalf("rollback left %d agreement vehicles: %v", n, err)
			}
			if reason != "payment" {
				if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM attachments WHERE vehicle_id=$1`, second).Scan(&n); err != nil || n != 1 {
					t.Fatalf("remaining protected attachments=%d, err=%v", n, err)
				}
			}
			if reason == "previous owner" {
				oldOwner := personArchiveFile(t, personArchive(t, h, secondOwner), "anhaenge.json")
				currentOwner := personArchiveFile(t, personArchive(t, h, owner), "anhaenge.json")
				if !strings.Contains(oldOwner, "protected") || strings.Contains(currentOwner, "protected") {
					t.Fatal("retained attachment was not exported exclusively to its recorded owner")
				}
			}
		})
	}
}

func TestAccessIssuanceRechecksRetiredMediumAndDeletedCustomer(t *testing.T) {
	for _, retire := range []bool{false, true} {
		t.Run(fmt.Sprintf("retire-%t", retire), func(t *testing.T) {
			h := testHandler(t)
			ctx := t.Context()
			id := createIntegrationPerson(t, h)
			var medium int64
			if err := h.Pool.QueryRow(ctx, `INSERT INTO access_media(kind,label) VALUES('karte',$1) RETURNING id`, fmt.Sprintf("reverse %d", id)).Scan(&medium); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM access_media WHERE id=$1`, medium) })
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			var waiting string
			var want int
			if retire {
				_, err = tx.Exec(ctx, `UPDATE access_media SET retired=true WHERE id=$1`, medium)
				waiting, want = "SELECT id FROM access_media WHERE id=$1 FOR UPDATE%", http.StatusConflict
			} else {
				_, err = tx.Exec(ctx, `DELETE FROM persons WHERE id=$1`, id)
				waiting, want = "INSERT INTO access_media_loans%", http.StatusBadRequest
			}
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan int, 1)
			go func() {
				done <- callJSON(h, h.IssueAccessMedium, http.MethodPost, "/api/access-media/x/issue", strconv.FormatInt(medium, 10), map[string]any{"person_id": id}).Code
			}()
			waitLocked(t, ctx, h, waiting, func() bool { return len(done) > 0 })
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			if got := <-done; got != want {
				t.Fatalf("issue returned %d, want %d", got, want)
			}
			var loans int
			if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM access_media_loans WHERE medium_id=$1`, medium).Scan(&loans); err != nil || loans != 0 {
				t.Fatalf("loans=%d err=%v", loans, err)
			}
		})
	}
}

func TestAccessCustodyRechecksCommittedLoan(t *testing.T) {
	for _, operation := range []string{"delete customer", "retire medium", "delete medium"} {
		t.Run(operation, func(t *testing.T) {
			h := testHandler(t)
			ctx := t.Context()
			customer := createIntegrationPerson(t, h)
			label := fmt.Sprintf("Regression %d", customer)
			var medium int64
			if err := h.Pool.QueryRow(ctx, `INSERT INTO access_media(kind,label) VALUES('karte',$1) RETURNING id`, label).Scan(&medium); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM access_media WHERE id=$1`, medium) })
			tx, err := h.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			// Stop the issuing handler after it locks the medium, at its customer
			// lookup. Queue the competing operation before releasing the customer.
			if _, err := tx.Exec(ctx, `SELECT id FROM persons WHERE id=$1 FOR UPDATE`, customer); err != nil {
				t.Fatal(err)
			}
			issue := make(chan int, 1)
			go func() {
				issue <- callJSON(h, h.IssueAccessMedium, http.MethodPost, "/api/access-media/x/issue",
					strconv.FormatInt(medium, 10), map[string]any{"person_id": customer}).Code
			}()
			waitLocked(t, ctx, h, "INSERT INTO access_media_loans%", func() bool { return len(issue) > 0 })
			done := make(chan int, 1)
			var waiting string
			if operation == "delete customer" {
				waiting = "SELECT id FROM persons WHERE id=$1 FOR UPDATE%"
				go func() {
					done <- callJSON(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", strconv.FormatInt(customer, 10), nil).Code
				}()
			} else {
				waiting = "SELECT id FROM access_media WHERE id=$1 FOR UPDATE%"
				go func() {
					if operation == "delete medium" {
						done <- callJSON(h, h.DeleteAccessMedium, http.MethodDelete, "/api/access-media/x", strconv.FormatInt(medium, 10), nil).Code
					} else {
						done <- callJSON(h, h.UpdateAccessMedium, http.MethodPut, "/api/access-media/x", strconv.FormatInt(medium, 10), map[string]any{"kind": "karte", "label": label, "retired": true}).Code
					}
				}()
			}
			waitLocked(t, ctx, h, waiting, func() bool { return len(done) > 0 })
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			if code := <-issue; code != http.StatusCreated {
				t.Fatalf("issue returned %d", code)
			}
			if code := <-done; code != http.StatusConflict {
				t.Fatalf("concurrent %s returned %d", operation, code)
			}
			var active bool
			if err := h.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM access_media m JOIN access_media_loans l ON l.medium_id=m.id
				WHERE m.id=$1 AND NOT m.retired AND l.person_id=$2 AND l.returned_on IS NULL)`, medium, customer).Scan(&active); err != nil || !active {
				t.Fatalf("custody not preserved: active=%t, err=%v", active, err)
			}
		})
	}
}
