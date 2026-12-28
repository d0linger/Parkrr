//go:build integration

package handlers

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/models"
)

func TestPriceChangeMailNamesTheCurrencyOnce(t *testing.T) {
	body := priceChangeBody("Eva Muster", indexVehicle{Label: "Wohnwagen", Period: models.BillingMonthly,
		OldRate: 1200, NewRate: 1234.5, ChangePct: 2.88,
		BaseMonth: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), EffectiveFrom: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)},
		time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC), "Halle")
	if !strings.Contains(body, "beträgt der Preis 1.234,50 € pro Monat (bisher 1.200,00 €).") {
		t.Fatalf("price sentence: %s", body)
	}
}

// camtBatch is one booked credit with several details, as banks send a Sammelbuchung.
func camtBatch(entryRef string, details ...string) string {
	return `<Document><BkToCstmrStmt><Stmt><Acct><Id><IBAN>AT611904300234573201</IBAN></Id></Acct><Ntry>` +
		`<Amt Ccy="EUR">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-10-10</Dt></BookgDt>` +
		`<AcctSvcrRef>` + entryRef + `</AcctSvcrRef><NtryDtls>` + strings.Join(details, "") +
		`</NtryDtls></Ntry></Stmt></BkToCstmrStmt></Document>`
}

func camtDetail(ref, direction, amount, text string) string {
	d := `<TxDtls>`
	if ref != "" {
		d += `<Refs><AcctSvcrRef>` + ref + `</AcctSvcrRef></Refs>`
	}
	d += `<AmtDtls><TxAmt><Amt Ccy="EUR">` + amount + `</Amt></TxAmt></AmtDtls>`
	if direction != "" {
		d += `<CdtDbtInd>` + direction + `</CdtDbtInd>`
	}
	return d + `<RmtInf><Ustrd>` + text + `</Ustrd></RmtInf></TxDtls>`
}

func TestCamtBatchLeavesDebitsOut(t *testing.T) {
	doc := camtBatch("B1", camtDetail("", "CRDT", "150.00", "Miete"), camtDetail("", "DBIT", "50.00", "Rücklastschrift"),
		camtDetail("", "", "20.00", "ohne Richtung"),
		// A debit is left out before it is judged: its currency must not stop the import.
		strings.Replace(camtDetail("", " DBIT ", "7.00", "Spesen"), `Ccy="EUR"`, `Ccy="USD"`, 1))
	got, skipped, err := parseCamt053([]byte(doc))
	if err != nil || len(got) != 2 || skipped != 2 || got[0].Amount != 150 || got[1].Amount != 20 {
		t.Fatalf("credits %+v, skipped %d, err %v", got, skipped, err)
	}
	// The position in the batch stays part of the reference, so that a statement imported
	// earlier is recognized again.
	if !strings.HasSuffix(got[0].Ref, ":B1/1") || !strings.HasSuffix(got[1].Ref, ":B1/3") {
		t.Fatalf("refs %q %q", got[0].Ref, got[1].Ref)
	}
}

// Banks fill the reference of a detail with a placeholder. Each payment still counts, and
// the one an earlier version stored under the bare reference is not imported twice.
func TestCamtBatchKeepsEveryPlaceholderPayment(t *testing.T) {
	doc := camtBatch("B2", camtDetail("NOTPROVIDED", "", "60.00", "eins"), camtDetail(" ", "", "25.00", "zwei"),
		camtDetail("NOTPROVIDED", "", "15.00", "drei"), camtDetail("EIGEN", "", "5.00", "vier"))
	got, _, err := parseCamt053([]byte(doc))
	if err != nil || len(got) != 4 {
		t.Fatalf("credits %+v, err %v", got, err)
	}
	for i, want := range []string{":B2", ":B2/2", ":B2/3", ":EIGEN"} {
		if !strings.HasSuffix(got[i].Ref, want) {
			t.Errorf("detail %d has ref %q, want …%s", i+1, got[i].Ref, want)
		}
	}
}

func TestImportNumbers(t *testing.T) {
	for in, want := range map[string]float64{"1.200": 1200, "1.200,50": 1200.5, "12.345.678,9": 12345678.9,
		"85": 85, "85,50": 85.5, "85.50": 85.5, "1 200,00": 1200, "0,5": 0.5, "-12,50": -12.5} {
		if got, err := parseImportMoney(in); err != nil || got == nil || *got != want {
			t.Errorf("parseImportMoney(%q) = %v, %v, want %v", in, got, err, want)
		}
	}
	// 1,200 could be 1.20 or 1200, so nobody guesses.
	for _, in := range []string{"NaN", "Inf", "-inf", "1,200", "0.125", "1.20.50", "1.2000", "1,200.50", "0x10", "1e3", "abc", "."} {
		if got, err := parseImportMoney(in); err == nil {
			t.Errorf("parseImportMoney(%q) = %v, want an error", in, *got)
		}
	}
	// A length has no thousands: 1.200 is one meter twenty.
	for in, want := range map[string]float64{"1.200": 1.2, "6,1": 6.1, "6.1": 6.1} {
		if got, err := parseImportNumber(in); err != nil || got == nil || *got != want {
			t.Errorf("parseImportNumber(%q) = %v, %v, want %v", in, got, err, want)
		}
	}
	for _, in := range []string{"NaN", "Inf", "0x10"} {
		if got, err := parseImportNumber(in); err == nil {
			t.Errorf("parseImportNumber(%q) = %v, want an error", in, *got)
		}
	}
}

func TestCSVKeepsNegativeAmountsNumeric(t *testing.T) {
	for in, want := range map[string]string{csvMoney(-12.5): "-12,50", csvMoney(-1234): "-1234,00",
		"-1+2": "'-1+2", "-12,50+1": "'-12,50+1", "-A1": "'-A1", "+12,50": "'+12,50", "-": "'-"} {
		if got := csvSafe(in); got != want {
			t.Errorf("csvSafe(%q) = %q, want %q", in, got, want)
		}
	}
}

// The contract names the price that applies, not the one before the last adjustment.
func TestContractShowsTheIndexedPrice(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	h.Now = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	_, vid, _ := seasonFixture(t, h, "")
	change := func(from string, rate float64) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `INSERT INTO vehicle_rate_changes (vehicle_id, effective_from, rate, previous_rate, reason)
			VALUES ($1, $2, $3, 60, 'Test')`, vid, from, rate); err != nil {
			t.Fatal(err)
		}
	}
	price := func() string {
		t.Helper()
		f, _, err := h.contractFields(ctx, h.Pool, vid)
		if err != nil {
			t.Fatal(err)
		}
		return f["preis"]
	}
	if got := price(); got != "60,00 €" {
		t.Fatalf("agreed price: %q", got)
	}
	change("2026-12-01", 99)
	change("2027-01-01", 120)
	if got := price(); got != "99,00 €" {
		t.Fatalf("price in December: %q, want 99,00 €", got)
	}
	// A contract that starts later names the price of its first day.
	if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET start_date='2027-02-01' WHERE id=$1`, vid); err != nil {
		t.Fatal(err)
	}
	if got := price(); got != "120,00 €" {
		t.Fatalf("price at a later start: %q, want 120,00 €", got)
	}
}

// Credit received in a closed tax year stays untouched, but does not stop newer credit.
func TestLockedCreditDoesNotBlockNewerCredit(t *testing.T) {
	h := testHandler(t)
	ctx := context.Background()
	const lockedYear = 2091
	pay := func(pid int64, day string, amount float64) int64 {
		t.Helper()
		var id int64
		if err := h.Pool.QueryRow(ctx, `INSERT INTO payments (person_id, amount, paid_on, method) VALUES ($1,$2,$3,'bar') RETURNING id`,
			pid, amount, day).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	apply := func(pid int64) (int, string) {
		t.Helper()
		w := callJSON(h, h.ApplyCredit, http.MethodPost, "/api/persons/x/apply-credit", strconv.FormatInt(pid, 10), nil)
		return w.Code, w.Body.String()
	}
	integrityLockTaxYear(t, h, lockedYear)

	charges := createIntegrationPerson(t, h)
	pay(charges, "2091-05-01", 50)
	pay(charges, "2092-05-01", 50)
	item := mkChargeP(t, h, charges, "Strom", 50, "2026-01-10")
	if code, body := apply(charges); code != http.StatusOK || !strings.Contains(body, `"settled":1`) || !chargePaid(t, h, item) {
		t.Fatalf("charge with newer credit: %d %s", code, body)
	}
	second := mkChargeP(t, h, charges, "Wasser", 50, "2026-01-11")
	if code, body := apply(charges); code != http.StatusConflict || !strings.Contains(body, strconv.Itoa(lockedYear)) || chargePaid(t, h, second) {
		t.Fatalf("charge with only locked credit: %d %s, want 409", code, body)
	}

	invoiced, _, _ := seasonFixture(t, h, "")
	withAddress(t, h, invoiced)
	iv := mustInvoice(t, h, invoiced)
	old, recent := pay(invoiced, "2091-05-01", 5), pay(invoiced, "2092-05-01", 20)
	if code, body := apply(invoiced); code != http.StatusOK {
		t.Fatalf("invoice with newer credit: %d %s", code, body)
	}
	applied := func(payment int64) (sum float64) {
		t.Helper()
		if err := h.Pool.QueryRow(ctx, `SELECT COALESCE(sum(amount),0) FROM invoice_payments WHERE payment_id=$1 AND invoice_id=$2`, payment, iv.ID).Scan(&sum); err != nil {
			t.Fatal(err)
		}
		return sum
	}
	if applied(old) != 0 || applied(recent) != 20 {
		t.Fatalf("applied %v from the closed year and %v from the open one, want 0 and 20", applied(old), applied(recent))
	}
	if code, body := apply(invoiced); code != http.StatusConflict {
		t.Fatalf("invoice with only locked credit: %d %s, want 409", code, body)
	}
}

func TestPeriodPaymentBackfillIsAudited(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	aid := mkAgreement(t, h, pid, 30, "monthly", firstOfMonthMonthsAgo(3).Format("2006-01-02"))
	key := firstOfMonthMonthsAgo(3).Format("2006-01")
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO flat_rate_period_payments (period_id, period_key) VALUES ($1,$2)`, aid, key); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := h.BackfillPeriodPayments(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := h.Pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_log a JOIN payments p ON p.id=a.entity_id
		WHERE a.entity='payment' AND a.action='create' AND a.username='system' AND p.person_id=$1 AND p.settles_period=$2
		  AND a.changes->'settles_period'->>'new'=$2`, pid, key).Scan(&n); err != nil || n != 1 {
		t.Fatalf("audit entries for the backfilled payment: %d %v, want 1", n, err)
	}
}
