package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// Only messages recorded for this person may be changed by deletion.
func TestMailLogAnonymisierungTrifftGenauDieEigeneAdresse(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()

	// Eigene Adresse mit Jokerzeichen: erlaubt, und der bisherige Vergleich hätte sie
	// zum Platzhalter gemacht.
	tag := strconv.FormatInt(time.Now().UnixNano(), 10)
	wildcard := "%@%"
	var pid int64
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO persons (first_name, last_name, email) VALUES ('Joker','Integration',$1) RETURNING id`,
		wildcard).Scan(&pid); err != nil {
		t.Fatalf("Person anlegen: %v", err)
	}

	// Drei Protokollzeilen: eine fremde, eine mit der eigenen Adresse in einer Liste,
	// und eine, in der die eigene Adresse nur als Teilstring steckt.
	rows := map[string]string{
		"fremd":      "susan-" + tag + "@example.at",
		"eigen":      wildcard,
		"mehrere":    "a-" + tag + "@example.at, " + wildcard,
		"teilstueck": "x" + wildcard + "y@example.at",
	}
	ids := map[string]int64{}
	for name, rec := range rows {
		var id int64
		var owner *int64
		if name == "eigen" {
			owner = &pid
		}
		if err := h.Pool.QueryRow(ctx,
			`INSERT INTO mail_log (recipients, subject, ok, person_id) VALUES ($1,$2,true,$3) RETURNING id`,
			rec, "Testlauf "+tag, owner).Scan(&id); err != nil {
			t.Fatalf("mail_log %s: %v", name, err)
		}
		ids[name] = id
	}
	t.Cleanup(func() {
		for _, id := range ids {
			_, _ = h.Pool.Exec(context.Background(), `DELETE FROM mail_log WHERE id=$1`, id)
		}
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodDelete, "/api/persons/"+strconv.FormatInt(pid, 10), nil)
	req.SetPathValue("id", strconv.FormatInt(pid, 10))
	h.DeletePerson(rec, req)
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("Löschen: %d — %s", rec.Code, rec.Body.String())
	}

	want := map[string]bool{"fremd": false, "eigen": true, "teilstueck": false, "mehrere": false}
	for name, anonymized := range want {
		var got string
		if err := h.Pool.QueryRow(ctx, `SELECT recipients FROM mail_log WHERE id=$1`, ids[name]).Scan(&got); err != nil {
			t.Fatalf("lesen %s: %v", name, err)
		}
		if (got == "anonymisiert") != anonymized {
			if anonymized {
				t.Errorf("%s: die eigene Adresse muss verschwinden, steht aber noch: %q", name, got)
			} else {
				t.Errorf("%s: eine FREMDE Zeile wurde mitgelöscht (%q) — der Vergleich greift zu weit", name, got)
			}
		}
	}
}

// Matching uses the customer ID even when the profile address contains whitespace.
func TestMailLogAnonymisierungTrimmtAuchDieGespeicherteAdresse(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()

	tag := strconv.FormatInt(time.Now().UnixNano(), 10)
	clean := "lueckenhaft-" + tag + "@example.at"
	padded := " 	" + clean + " "

	var pid int64
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO persons (first_name, last_name, email) VALUES ('Leerraum','Integration',$1) RETURNING id`,
		padded).Scan(&pid); err != nil {
		t.Fatalf("Person anlegen: %v", err)
	}
	var logID int64
	if err := h.Pool.QueryRow(ctx,
		`INSERT INTO mail_log (recipients, subject, ok, person_id) VALUES ($1,$2,true,$3) RETURNING id`,
		clean, "Testlauf "+tag, pid).Scan(&logID); err != nil {
		t.Fatalf("mail_log: %v", err)
	}
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM mail_log WHERE id=$1`, logID) })

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodDelete, "/api/persons/"+strconv.FormatInt(pid, 10), nil)
	req.SetPathValue("id", strconv.FormatInt(pid, 10))
	h.DeletePerson(rec, req)
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("Löschen: %d — %s", rec.Code, rec.Body.String())
	}

	var got string
	if err := h.Pool.QueryRow(ctx, `SELECT recipients FROM mail_log WHERE id=$1`, logID).Scan(&got); err != nil {
		t.Fatalf("lesen: %v", err)
	}
	if got != "anonymisiert" {
		t.Errorf("die Adresse muss auch bei gespeichertem Leerraum verschwinden, steht aber noch: %q", got)
	}
}
