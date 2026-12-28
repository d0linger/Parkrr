package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/usermsg"
)

type portalLinkReadFunc func([]byte) (int, error)

func (read portalLinkReadFunc) Read(p []byte) (int, error) { return read(p) }

func TestCreatePortalLinkAnonymizedWhileReadingBody(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)
	req := httptest.NewRequest(http.MethodPost, "/api/persons/"+pids+"/portal-link", strings.NewReader(`{}`))
	req.SetPathValue("id", pids)
	body := req.Body
	anonymized := false
	req.Body = io.NopCloser(portalLinkReadFunc(func(p []byte) (int, error) {
		if !anonymized {
			anonymized = true
			ar := httptest.NewRequest(http.MethodPost, "/api/persons/"+pids+"/anonymize", nil)
			ar.SetPathValue("id", pids)
			aw := httptest.NewRecorder()
			h.AnonymizePerson(aw, ar)
			if aw.Code != http.StatusOK {
				t.Fatalf("anonymize: %d %s", aw.Code, aw.Body.String())
			}
		}
		return body.Read(p)
	}))
	w := httptest.NewRecorder()
	h.CreatePortalLink(w, req)
	if w.Code != http.StatusConflict {
		t.Fatalf("create portal link: %d %s, want 409", w.Code, w.Body.String())
	}
	var count int
	if err := h.Pool.QueryRow(context.Background(), `SELECT count(*) FROM self_service_tokens WHERE person_id=$1`, pid).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("stored %d tokens after anonymization", count)
	}
}

// createPortalLink issues a link for pid and returns the raw token.
func createPortalLink(t *testing.T, h *Handler, pid int64) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/persons/"+strconv.FormatInt(pid, 10)+"/portal-link",
		bytes.NewReader([]byte(`{}`)))
	req.SetPathValue("id", strconv.FormatInt(pid, 10))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.CreatePortalLink(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create portal link: %d %s", w.Code, w.Body.String())
	}
	var res struct {
		Link string `json:"link"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	i := strings.Index(res.Link, "/#/portal/")
	if i < 0 {
		t.Fatalf("link missing portal path: %q", res.Link)
	}
	return res.Link[i+len("/#/portal/"):]
}

func getPortalSummary(t *testing.T, h *Handler, token string) *httptest.ResponseRecorder {
	t.Helper()
	// Token travels in the Authorization header, not the URL path (SEC-01).
	req := httptest.NewRequest(http.MethodGet, "/api/portal/summary", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	h.PortalSummary(w, req)
	return w
}

func TestPortalLinkManagement(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	pids := strconv.FormatInt(pid, 10)

	raw := createPortalLink(t, h, pid)
	_ = createPortalLink(t, h, pid) // a second token

	list := func() []portalLinkInfo {
		req := httptest.NewRequest(http.MethodGet, "/api/persons/"+pids+"/portal-links", nil)
		req.SetPathValue("id", pids)
		w := httptest.NewRecorder()
		h.ListPortalLinks(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("list: %d %s", w.Code, w.Body.String())
		}
		var out []portalLinkInfo
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode list: %v", err)
		}
		return out
	}

	if got := list(); len(got) != 2 {
		t.Fatalf("expected 2 links, got %d", len(got))
	}

	// Use the first token so last_used_at is recorded, then find its id.
	if _, ok := h.resolvePortalPerson(context.Background(), raw); !ok {
		t.Fatal("token should resolve before revoke")
	}
	var tid int64
	if err := h.Pool.QueryRow(context.Background(),
		`SELECT id FROM self_service_tokens WHERE token_hash=$1`, hashPortalToken(raw)).Scan(&tid); err != nil {
		t.Fatal(err)
	}

	// Revoke that single token.
	rreq := httptest.NewRequest(http.MethodPost, "/api/portal-links/"+strconv.FormatInt(tid, 10)+"/revoke", nil)
	rreq.SetPathValue("id", strconv.FormatInt(tid, 10))
	rw := httptest.NewRecorder()
	h.RevokePortalLink(rw, rreq)
	if rw.Code != http.StatusOK {
		t.Fatalf("revoke single: %d %s", rw.Code, rw.Body.String())
	}

	// The revoked one shows status "widerrufen" and carries last_used_at; the
	// other stays "aktiv".
	var revoked, active int
	for _, l := range list() {
		if l.ID == tid {
			if l.Status != "widerrufen" {
				t.Errorf("token %d status = %q, want widerrufen", tid, l.Status)
			}
			if l.LastUsedAt == nil {
				t.Error("used token should have last_used_at")
			}
			revoked++
		} else if l.Status == "aktiv" {
			active++
		}
	}
	if revoked != 1 || active != 1 {
		t.Errorf("revoked=%d active=%d, want 1/1", revoked, active)
	}
}

func TestSelfServicePortal(t *testing.T) {
	h := testHandler(t)
	compliantSeller(t, h)

	pid := createIntegrationPerson(t, h)
	seedHandoverVehicle(t, h) // unrelated vehicle for another person (noise)
	chargeFor(t, h, pid, 55.0)
	iv := createInvoice(t, h, pid)

	token := createPortalLink(t, h, pid)

	// Valid token → summary with the person's data.
	w := getPortalSummary(t, h, token)
	if w.Code != http.StatusOK {
		t.Fatalf("summary: %d %s", w.Code, w.Body.String())
	}
	var sum portalSummary
	if err := json.Unmarshal(w.Body.Bytes(), &sum); err != nil {
		t.Fatal(err)
	}
	if len(sum.Invoices) != 1 || sum.Invoices[0].Number != iv.Number {
		t.Errorf("invoices = %+v, want the one issued", sum.Invoices)
	}
	if sum.OpenTotal <= 0 {
		t.Errorf("open_total = %v, want > 0", sum.OpenTotal)
	}

	// Bogus token → 404.
	if bw := getPortalSummary(t, h, "not-a-real-token"); bw.Code != http.StatusNotFound {
		t.Errorf("bogus token: want 404, got %d", bw.Code)
	}

	// No Authorization header at all → 404 (portalBearer rejects it; SEC-01).
	noAuth := httptest.NewRequest(http.MethodGet, "/api/portal/summary", nil)
	naw := httptest.NewRecorder()
	h.PortalSummary(naw, noAuth)
	if naw.Code != http.StatusNotFound {
		t.Errorf("missing Authorization header: want 404, got %d", naw.Code)
	}

	// Own invoice PDF via the token.
	preq := httptest.NewRequest(http.MethodGet, "/api/portal/invoices/"+strconv.FormatInt(iv.ID, 10)+"/pdf", nil)
	preq.Header.Set("Authorization", "Bearer "+token)
	preq.SetPathValue("id", strconv.FormatInt(iv.ID, 10))
	pw := httptest.NewRecorder()
	h.PortalInvoicePDF(pw, preq)
	if pw.Code != http.StatusOK || !bytes.HasPrefix(pw.Body.Bytes(), []byte("%PDF-")) {
		t.Fatalf("portal pdf: %d", pw.Code)
	}

	// Another person's invoice must not be reachable with this token → 404.
	otherPid := createIntegrationPerson(t, h)
	chargeFor(t, h, otherPid, 10.0)
	otherIv := createInvoice(t, h, otherPid)
	oreq := httptest.NewRequest(http.MethodGet, "/api/portal/invoices/"+strconv.FormatInt(otherIv.ID, 10)+"/pdf", nil)
	oreq.Header.Set("Authorization", "Bearer "+token)
	oreq.SetPathValue("id", strconv.FormatInt(otherIv.ID, 10))
	ow := httptest.NewRecorder()
	h.PortalInvoicePDF(ow, oreq)
	if ow.Code != http.StatusNotFound {
		t.Errorf("cross-person PDF: want 404, got %d", ow.Code)
	}

	// Expiry → token stops working. Mint a fresh token, expire it, assert 404.
	expToken := createPortalLink(t, h, pid)
	if _, err := h.Pool.Exec(context.Background(),
		`UPDATE self_service_tokens SET expires_at = now() - interval '1 hour' WHERE token_hash = $1`,
		hashPortalToken(expToken)); err != nil {
		t.Fatalf("expire token: %v", err)
	}
	if ew := getPortalSummary(t, h, expToken); ew.Code != http.StatusNotFound {
		t.Errorf("expired token: want 404, got %d", ew.Code)
	}

	// Revoke → token stops working.
	rreq := httptest.NewRequest(http.MethodPost, "/api/persons/"+strconv.FormatInt(pid, 10)+"/portal-link/revoke", nil)
	rreq.SetPathValue("id", strconv.FormatInt(pid, 10))
	rw := httptest.NewRecorder()
	h.RevokePortalLinks(rw, rreq)
	if rw.Code != http.StatusOK {
		t.Fatalf("revoke: %d %s", rw.Code, rw.Body.String())
	}
	if aw := getPortalSummary(t, h, token); aw.Code != http.StatusNotFound {
		t.Errorf("after revoke: want 404, got %d", aw.Code)
	}
}

// TestAnonymizeRevokesPortalTokens: anonymizing a person must also revoke their
// self-service portal links — otherwise a live magic link keeps exposing the
// (now-scrubbed) record after a GDPR anonymization (finding H-05).
func TestAnonymizeRevokesPortalTokens(t *testing.T) {
	h := testHandler(t)
	pid := createIntegrationPerson(t, h)
	token := createPortalLink(t, h, pid)

	if w := getPortalSummary(t, h, token); w.Code != http.StatusOK {
		t.Fatalf("summary before anonymize: %d %s", w.Code, w.Body.String())
	}

	areq := httptest.NewRequest(http.MethodPost, "/api/persons/"+strconv.FormatInt(pid, 10)+"/anonymize", nil)
	areq.SetPathValue("id", strconv.FormatInt(pid, 10))
	aw := httptest.NewRecorder()
	h.AnonymizePerson(aw, areq)
	if aw.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", aw.Code, aw.Body.String())
	}

	if w := getPortalSummary(t, h, token); w.Code != http.StatusNotFound {
		t.Errorf("portal token still works after anonymize: got %d, want 404", w.Code)
	}

	// Creating a new portal link for an anonymized person must be refused (409 Conflict).
	pids := strconv.FormatInt(pid, 10)
	creq := httptest.NewRequest(http.MethodPost, "/api/persons/"+pids+"/portal-link", bytes.NewReader([]byte(`{}`)))
	creq.SetPathValue("id", pids)
	creq.Header.Set("Content-Type", "application/json")
	cw := httptest.NewRecorder()
	h.CreatePortalLink(cw, creq)
	if cw.Code != http.StatusConflict {
		t.Errorf("create portal link for anonymized person: got %d, want 409", cw.Code)
	}
	if !strings.Contains(cw.Body.String(), usermsg.German("person is anonymized (DSGVO Art. 17)")) {
		t.Errorf("expected anonymized error message, got: %s", cw.Body.String())
	}

	// Even if an unrevoked token row existed for the anonymized person, resolvePortalPerson must fail.
	raw, hash, err := newPortalToken()
	if err != nil {
		t.Fatalf("newPortalToken: %v", err)
	}
	if _, err := h.Pool.Exec(context.Background(),
		`INSERT INTO self_service_tokens (token_hash, person_id, expires_at) VALUES ($1,$2,now()+interval '1 day')`,
		hash, pid); err != nil {
		t.Fatalf("insert token: %v", err)
	}
	if _, ok := h.resolvePortalPerson(context.Background(), raw); ok {
		t.Error("resolvePortalPerson must not resolve token for anonymized person")
	}
	if sw := getPortalSummary(t, h, raw); sw.Code != http.StatusNotFound {
		t.Errorf("portal summary for anonymized person token: got %d, want 404", sw.Code)
	}
}

// Der Portal-Link ist ein Bearer-Link, der einen Kunden um Geld bittet. Ohne den
// Namen des Betriebs war die Mail unsigniert — ein blanker Token von niemandem,
// und der Kunde kennt "Parkrr" nicht. Ist kein Betriebsname gesetzt (frische
// Instanz, seller_name ist ein freies Feld), bleibt die Mail wie zuvor.
func TestPortalMailBodySignsWithOperator(t *testing.T) {
	exp := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	signed := portalMailBody("Anna Gruber", "Stellplatz Gruber GmbH", "https://example.invalid/#/portal/tok", exp)
	if !strings.Contains(signed, "Stellplatz Gruber GmbH") {
		t.Errorf("Betriebsname fehlt in der signierten Mail:\n%s", signed)
	}
	if !strings.HasSuffix(strings.TrimSpace(signed), "Stellplatz Gruber GmbH") {
		t.Errorf("Betriebsname steht nicht als Signatur am Ende:\n%s", signed)
	}
	unsigned := portalMailBody("Anna Gruber", "", "https://example.invalid/#/portal/tok", exp)
	if !strings.HasSuffix(strings.TrimSpace(unsigned), "Mit freundlichen Grüßen") {
		t.Errorf("ohne Betriebsname darf nichts angehängt werden:\n%s", unsigned)
	}
}
