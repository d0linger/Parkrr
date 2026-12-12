package handlers

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/mail"
)

const portalDefaultTTLDays = 30

func hashPortalToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func newPortalToken() (raw, hash string, err error) {
	b := make([]byte, 32)
	if _, err = rand.Read(b); err != nil {
		return "", "", err
	}
	raw = base64.RawURLEncoding.EncodeToString(b)
	return raw, hashPortalToken(raw), nil
}

// resolvePortalPerson validates a raw token and, on success, touches last_used_at
// and returns the owning person id. A missing/expired/revoked token yields false.
// Tokens of anonymized persons (DSGVO Art. 17) never resolve.
func (h *Handler) resolvePortalPerson(ctx context.Context, rawToken string) (int64, bool) {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" || len(rawToken) > 200 {
		return 0, false
	}
	var pid int64
	err := h.Pool.QueryRow(ctx,
		`UPDATE self_service_tokens SET last_used_at = now()
		   WHERE token_hash = $1 AND NOT revoked AND expires_at > now()
		     AND person_id IN (SELECT id FROM persons WHERE NOT anonymized)
		 RETURNING person_id`, hashPortalToken(rawToken)).Scan(&pid)
	if err != nil {
		// No matching row = invalid/expired/revoked token (the normal 404 path).
		// A different error is an infra failure worth surfacing in the logs.
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.Error("portal token lookup failed", "err", err)
		}
		return 0, false
	}
	return pid, true
}

// portalBearer extracts the raw self-service token from the Authorization header.
// The token lives in a header, not the URL path, so it never reaches access or
// reverse-proxy logs, browser history, or Referer (finding SEC-01).
func portalBearer(r *http.Request) (string, bool) {
	const prefix = "Bearer "
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(authz, prefix) {
		return "", false
	}
	token := strings.TrimSpace(authz[len(prefix):])
	if token == "" {
		return "", false
	}
	return token, true
}

// portalPerson resolves the bearer token to the owning person id, or reports
// failure (missing header / invalid / expired / revoked token).
func (h *Handler) portalPerson(r *http.Request) (int64, bool) {
	token, ok := portalBearer(r)
	if !ok {
		return 0, false
	}
	return h.resolvePortalPerson(r.Context(), token)
}

// portalStillAuthorized repeats resolvePortalPerson's check inside a portal write
// transaction and locks the person and the link FOR SHARE until tx ends. Between
// the check at the start of the request and the write lie parsing, validation and
// PDF rendering; an anonymization or revocation that commits in that window would
// otherwise be followed by a fresh portal row carrying personal data. Both write
// exactly these rows: one that committed first is seen here, one that comes later
// waits for this write and then purges it with everything else. Person before
// link, in AnonymizePerson's order. Expiry is checked in a statement of its own
// after the link lock: now() is the transaction start, and the locking
// statement's own timestamp predates its wait — both could pass a link that
// expired while the request waited.
func portalStillAuthorized(ctx context.Context, tx pgx.Tx, r *http.Request, pid int64) (bool, error) {
	token, ok := portalBearer(r)
	if !ok {
		return false, nil
	}
	var anonymized bool
	err := tx.QueryRow(ctx, `SELECT anonymized FROM persons WHERE id=$1 FOR SHARE`, pid).Scan(&anonymized)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && anonymized) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var expires time.Time
	err = tx.QueryRow(ctx,
		`SELECT expires_at FROM self_service_tokens
		  WHERE token_hash = $1 AND person_id = $2 AND NOT revoked
		  FOR SHARE`, hashPortalToken(token), pid).Scan(&expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var live bool
	err = tx.QueryRow(ctx, `SELECT $1::timestamptz > statement_timestamp()`, expires).Scan(&live)
	return live && err == nil, err
}

// CreatePortalLink issues a self-service magic link for a person (editor+),
// optionally e-mailing it. Body (optional JSON): {"days":1..365, "send":bool}.
func (h *Handler) CreatePortalLink(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var email, first, last string
	var anonymized bool
	if err := h.Pool.QueryRow(r.Context(),
		`SELECT email, first_name, last_name, anonymized FROM persons WHERE id=$1`, id,
	).Scan(&email, &first, &last, &anonymized); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "person not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// DSGVO Art. 17: Anonymisierte Personen haben keinen aktiven Portalzugang mehr.
	// Neue Links dürfen nicht erstellt werden, da sie über Invoices/PDFs alte
	// Stammdaten/Belege exponieren würden (vgl. AnonymizePerson, UpdatePerson).
	if anonymized {
		writeError(w, http.StatusConflict, "person is anonymized (DSGVO Art. 17)")
		return
	}

	var req struct {
		Days int  `json:"days"`
		Send bool `json:"send"`
	}
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	ttlDays := portalDefaultTTLDays
	if req.Days >= 1 && req.Days <= 365 {
		ttlDays = req.Days
	}
	expires := time.Now().Add(time.Duration(ttlDays) * 24 * time.Hour)

	raw, hash, err := newPortalToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create token")
		return
	}
	var createdBy *int64
	if u, ok := auth.UserFrom(r.Context()); ok {
		createdBy = &u.ID
	}
	// Kein Aufräumen mehr an dieser Stelle. Die frühere Anweisung löschte mit
	// `WHERE revoked OR expires_at < …`: der linke Zweig trug KEINE Frist, traf also
	// jede widerrufene Zeile sofort, und die Anweisung war auf keine Person
	// eingeschränkt — das Ausstellen EINES neuen Links für IRGENDWEN entfernte die
	// widerrufenen Zeilen ALLER Personen, womit der Status "widerrufen" in
	// ListPortalLinks nicht mehr erreichbar war. Ein Widerruf wirkt ohnehin sofort
	// (der Anmeldeweg liest `revoked`); die Zeile muss er nicht entfernen.
	//
	// Und die verbleibende Hälfte gehört nicht hierher: server.expirySweeps räumt
	// dieselbe Tabelle beim Start und danach stündlich auf — bewusst NUR über
	// `expires_at`, denn die Frist soll auch für widerrufene Zeilen gelten. Zweimal
	// dieselbe Bedingung an zwei Orten ist genau die Konstellation, aus der der obige
	// Fehler entstand — der Sweep ist der eine Besitzer.
	// Ausstellen, dann Versenden. Der Link wird ZUERST gespeichert (eigene
	// Transaktion, Person FOR SHARE gesperrt und nicht anonymisiert): eine Mail mit
	// einem Link, den es nicht gibt, kann so nicht entstehen. Der Versand läuft danach
	// in einer zweiten Transaktion, die die Person erneut FOR SHARE sperrt und Adresse
	// und Name erst UNTER dieser Sperre liest. Eine Anonymisierung, die dazwischen
	// committete, ist gesehen (und hat den Link bereits widerrufen): dann geht keine
	// Mail hinaus. Eine, die danach kommt, wartet, bis die Mail draußen ist (Muster:
	// holdRecipient). Beide Transaktionen hängen nicht am Context des Aufrufers.
	// Der Betriebsname wird VOR den Transaktionen gelesen: währenddessen eine zweite
	// Poolverbindung zu holen, hielte bei ausgelastetem Pool beide fest.
	operator := ""
	if req.Send {
		if bs, err := h.loadBillingSettings(r.Context()); err == nil {
			operator = strings.TrimSpace(bs.SellerName)
		}
	}
	txCtx, txCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 45*time.Second)
	defer txCancel()
	var tokenID int64
	if err := h.Pool.QueryRow(txCtx,
		`WITH p AS (SELECT id, email FROM persons
		             WHERE id=$2 AND NOT anonymized FOR SHARE),
		      ins AS (INSERT INTO self_service_tokens (token_hash, person_id, expires_at, created_by)
		              SELECT $1, p.id, $3, $4 FROM p RETURNING id)
		 SELECT ins.id, p.email FROM ins, p`,
		hash, id, expires, createdBy).Scan(&tokenID, &email); err != nil {
		// Recheck under a row lock: anonymization may finish while the body is read.
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusConflict, "person is anonymized (DSGVO Art. 17)")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not store token")
		return
	}

	base := strings.TrimRight(h.PublicBaseURL, "/")
	link := base + "/#/portal/" + raw

	emailed := false
	email = trim(email)
	// Only e-mail when an absolute base URL is configured — otherwise the link
	// would be a useless relative "/#/portal/…" in the recipient's mail client.
	if req.Send && h.Mail != nil && h.Mail.Enabled() && email != "" && base != "" {
		emailed, email = h.sendPortalLink(txCtx, id, tokenID, operator, link, expires, email)
	}
	// The token itself is never logged — only that a link was issued and until when.
	// entity_id is the TOKEN id, matching RevokePortalLink, so an issued link and its
	// later revocation resolve to the same entity; it used to record the person id, which
	// made the two impossible to correlate. person_id stays in the snapshot.
	// The link is stored even if the client has gone: its audit entry must not
	// depend on the request context either (actor identity is kept).
	auditCtx, auditCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
	defer auditCancel()
	h.auditCreated(r.WithContext(auditCtx), "portal-link", tokenID, "Self-Service-Link erstellt (gültig bis "+expires.Format("2006-01-02")+")",
		map[string]any{"person_id": id, "expires_at": expires.Format("2006-01-02"), "emailed": emailed})
	writeJSON(w, http.StatusCreated, map[string]any{
		"link":       link,
		"expires_at": expires,
		"emailed":    emailed,
		"has_email":  email != "",
	})
}

// sendPortalLink mails a stored portal link. The person is locked FOR SHARE and
// re-read under the lock; nothing is sent when they were anonymised in the
// meantime or the link was revoked. The delivery log is buffered and written
// after the transaction has returned its connection (with pool_max_conns=1 the
// logging insert would otherwise wait for the connection this transaction holds).
// It returns whether the mail went out and the address read under the lock.
//
// known is the address read when the link was stored. A database error keeps it
// (the person has an address, the mail just failed); only a successful read
// under the lock replaces it, empty when the person was anonymised meanwhile.
func (h *Handler) sendPortalLink(ctx context.Context, personID, tokenID int64, operator, link string, expires time.Time, known string) (bool, string) {
	deliveryCtx, flushMailLog := mail.BufferLog(ctx)
	defer flushMailLog()
	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		slog.Warn("portal link e-mail failed", "person", personID, "err", err)
		return false, known
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var email, first, last string
	if err := tx.QueryRow(ctx,
		`SELECT p.email, p.first_name, p.last_name FROM persons p
		  WHERE p.id=$1 AND NOT p.anonymized
		    AND EXISTS (SELECT 1 FROM self_service_tokens t WHERE t.id=$2 AND NOT t.revoked)
		  FOR SHARE OF p`, personID, tokenID).Scan(&email, &first, &last); err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("portal link e-mail failed", "person", personID, "err", err)
			return false, known
		}
		return false, ""
	}
	email = trim(email)
	if email == "" {
		return false, ""
	}
	sendCtx, cancel := context.WithTimeout(deliveryCtx, 20*time.Second)
	defer cancel()
	// Betreff und Signatur nennen den BETRIEB, nicht das Produkt — der Kunde
	// erkennt den Absender sonst nicht wieder und der Link wirkt wie Phishing.
	subject := "Ihr Zugang zu Ihren Unterlagen"
	if operator != "" {
		subject = "Ihr Zugang – " + operator
	}
	if err := h.Mail.Send(mail.ForPerson(sendCtx, personID), []string{email}, subject,
		portalMailBody(trim(first+" "+last), operator, link, expires)); err != nil {
		slog.Warn("portal link e-mail failed", "person", personID, "err", err)
		return false, email
	}
	_ = tx.Commit(ctx)
	return true, email
}

func portalMailBody(name, operator, link string, expires time.Time) string {
	var b strings.Builder
	if name != "" {
		fmt.Fprintf(&b, "Guten Tag %s,\n\n", name)
	} else {
		b.WriteString("Guten Tag,\n\n")
	}
	b.WriteString("über den folgenden Link können Sie jederzeit Ihre Gefährte, offenen Beträge und Rechnungen einsehen:\n\n")
	b.WriteString(link + "\n\n")
	fmt.Fprintf(&b, "Der Link ist bis %s gültig. Bitte geben Sie ihn nicht weiter.\n\n", expires.Format("02.01.2006"))
	// Ohne Absendernamen war die Mail unsigniert: ein blanker Token-Link von
	// niemandem. Zusammen mit dem Betriebsnamen im Portal-Kopf schliesst das die
	// Vertrauensluecke auf dem einzigen Weg, den der Kunde je zu sehen bekommt.
	b.WriteString("Mit freundlichen Grüßen\n")
	if operator != "" {
		b.WriteString(operator + "\n")
	}
	return b.String()
}

// portalLinkInfo is the metadata view of a token (never the raw token — only its
// hash is stored, so an existing link can't be re-shown).
type portalLinkInfo struct {
	ID         int64      `json:"id"`
	CreatedAt  time.Time  `json:"created_at"`
	ExpiresAt  time.Time  `json:"expires_at"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty"`
	Revoked    bool       `json:"revoked"`
	CreatedBy  string     `json:"created_by,omitempty"`
	Status     string     `json:"status"` // aktiv | abgelaufen | widerrufen
}

// ListPortalLinks returns a person's self-service tokens, newest first (editor+).
func (h *Handler) ListPortalLinks(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	rows, err := h.Pool.Query(r.Context(),
		`SELECT t.id, t.created_at, t.expires_at, t.last_used_at, t.revoked, COALESCE(u.username,'')
		   FROM self_service_tokens t
		   LEFT JOIN users u ON u.id = t.created_by
		  WHERE t.person_id = $1
		  ORDER BY t.created_at DESC`, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()
	now := time.Now()
	out := []portalLinkInfo{}
	for rows.Next() {
		var li portalLinkInfo
		if err := rows.Scan(&li.ID, &li.CreatedAt, &li.ExpiresAt, &li.LastUsedAt, &li.Revoked, &li.CreatedBy); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		switch {
		case li.Revoked:
			li.Status = "widerrufen"
		case li.ExpiresAt.Before(now):
			li.Status = "abgelaufen"
		default:
			li.Status = "aktiv"
		}
		out = append(out, li)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// RevokePortalLink revokes a single token by its id (editor+). Idempotent.
func (h *Handler) RevokePortalLink(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r) // token id
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	tag, err := h.Pool.Exec(r.Context(),
		`UPDATE self_service_tokens SET revoked = TRUE WHERE id = $1 AND NOT revoked`, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not revoke")
		return
	}
	n := tag.RowsAffected()
	if n > 0 {
		h.auditChange(r, "revoke", "portal-link", id, "Self-Service-Link widerrufen",
			diffFields(map[string]any{"revoked": false}, map[string]any{"revoked": true}))
	}
	writeJSON(w, http.StatusOK, map[string]any{"revoked": n})
}

// RevokePortalLinks revokes all active self-service tokens of a person (editor+).
func (h *Handler) RevokePortalLinks(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	tag, err := h.Pool.Exec(r.Context(),
		`UPDATE self_service_tokens SET revoked = TRUE WHERE person_id=$1 AND NOT revoked`, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not revoke")
		return
	}
	n := tag.RowsAffected()
	if n > 0 {
		h.auditChange(r, "revoke", "portal-link", id, fmt.Sprintf("%d Self-Service-Link(s) widerrufen", n),
			auditSnapshot(map[string]any{"revoked_count": n}))
	}
	writeJSON(w, http.StatusOK, map[string]any{"revoked": n})
}

type portalVehicle struct {
	// ID und Vertragsende braucht der Verlängerungswunsch (Ausbau 22); beides nur für
	// die eigenen Gefährte der Person hinter dem Link.
	ID      int64      `json:"id"`
	Label   string     `json:"label"`
	Status  string     `json:"status"`
	EndDate *time.Time `json:"end_date,omitempty"`
	// Höchste angenommene Version des Einstellvertrags für dieses Gefährt (Ausbau 30).
	ContractAccepted *int `json:"contract_accepted,omitempty"`
}

// portalContract ist die aktuelle Vertragsfassung (Ausbau 30), ohne den Text: den
// liefert /api/portal/contract je Gefährt als PDF mit eingesetzten Angaben.
type portalContract struct {
	Version int    `json:"version"`
	Title   string `json:"title"`
}

type portalInvoice struct {
	ID       int64      `json:"id"`
	Number   string     `json:"number"`
	IssuedOn time.Time  `json:"issued_on"`
	DueOn    *time.Time `json:"due_on"`
	Total    float64    `json:"total"`
	Open     float64    `json:"open"`
	Status   string     `json:"status"`
}

type portalSummary struct {
	// Der BETRIEB, nicht die Software. Das Portal ist ein Bearer-Link, der einen
	// Kunden um Geld bittet — ohne den Namen des Betriebs, bei dem er eingelagert hat,
	// liest die Seite wie ein Phishing-Versuch. Die Rechnung, die er auf derselben
	// Seite herunterlädt, nennt den Betrieb längst korrekt.
	OperatorName string          `json:"operator_name"`
	PersonName   string          `json:"person_name"`
	OpenTotal    float64         `json:"open_total"`
	Vehicles     []portalVehicle `json:"vehicles"`
	Invoices     []portalInvoice `json:"invoices"`
	// Übergabeprotokolle (Hundert 84): der Kunde sieht, was er unterschrieben hat —
	// Richtung, Datum, Zustandsnotizen. BEWUSST ohne das Unterschriftsbild: das
	// Portal ist ein Bearer-Link, und die gezeichnete Unterschrift ist der
	// personenbezogenste Datenpunkt der Anwendung — wer den Link mitliest, bekommt
	// sie nicht dazu.
	Handovers []portalHandover `json:"handovers"`
	Contract  *portalContract  `json:"contract"`
}

type portalHandover struct {
	VehicleLabel string    `json:"vehicle_label"`
	Direction    string    `json:"direction"` // einlagerung | auslagerung
	Notes        string    `json:"notes"`
	SignerName   string    `json:"signer_name"`
	CreatedAt    time.Time `json:"created_at"`
}

// PortalSummary is the PUBLIC read-only view behind a valid magic-link token.
func (h *Handler) PortalSummary(w http.ResponseWriter, r *http.Request) {
	pid, ok := h.portalPerson(r)
	if !ok {
		writeError(w, http.StatusNotFound, "Link ungültig oder abgelaufen")
		return
	}
	var out portalSummary
	out.Vehicles = []portalVehicle{}
	out.Invoices = []portalInvoice{}
	// seller_name ist ein freies Feld ohne Pflichtangabe: auf einer frisch
	// aufgesetzten Instanz ist es leer. Dann bleibt das Feld leer und die
	// Oberfläche fällt auf den Produktnamen zurück — wer Rechnungen stellt,
	// muss den Namen ohnehin setzen, die Lücke schliesst sich also von selbst.
	if bs, err := h.loadBillingSettings(r.Context()); err == nil {
		out.OperatorName = strings.TrimSpace(bs.SellerName)
	}

	if err := h.Pool.QueryRow(r.Context(),
		`SELECT trim(first_name || ' ' || last_name) FROM persons WHERE id=$1`, pid).Scan(&out.PersonName); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	vrows, err := h.Pool.Query(r.Context(),
		`SELECT v.id, COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), cat.name, 'Gefährt'), v.status, v.end_date,
		        (SELECT max(t.version) FROM contract_acceptances a JOIN contract_templates t ON t.id = a.template_id
		          WHERE a.vehicle_id = v.id AND a.person_id = v.person_id)
		   FROM vehicles v JOIN categories cat ON cat.id = v.category_id
		  WHERE v.person_id=$1 AND NOT v.archived
		  ORDER BY v.id`, pid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer vrows.Close()
	for vrows.Next() {
		var pv portalVehicle
		if err := vrows.Scan(&pv.ID, &pv.Label, &pv.Status, &pv.EndDate, &pv.ContractAccepted); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		out.Vehicles = append(out.Vehicles, pv)
	}
	if vrows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	irows, err := h.Pool.Query(r.Context(),
		`SELECT id, number, issued_on, due_on, total, paid_amount, canceled, cancels_id
		   FROM invoices WHERE person_id=$1
		  ORDER BY issued_on DESC, id DESC`, pid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer irows.Close()
	for irows.Next() {
		var (
			pi        portalInvoice
			paid      float64
			canceled  bool
			cancelsID *int64
		)
		if err := irows.Scan(&pi.ID, &pi.Number, &pi.IssuedOn, &pi.DueOn, &pi.Total, &paid, &canceled, &cancelsID); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		pi.Open = round2(pi.Total - paid)
		pi.Status = invoiceStatus(pi.Total, paid, canceled, cancelsID)
		// A canceled/storno document is not payable — keep it visible but with a
		// zero open amount so it doesn't render a pay-QR.
		if canceled || cancelsID != nil {
			pi.Open = 0
		}
		out.Invoices = append(out.Invoices, pi)
	}
	if irows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	// Übergabeprotokolle der eigenen Gefährte (Hundert 84) — Metadaten und
	// Zustandsnotizen, ohne Unterschriftsbild (Begründung am Struct). Gefiltert nach
	// dem beim Anlegen festgeschriebenen Halter (PRT-01), nicht nach dem heutigen:
	// ein umgehängtes Gefährt zeigt dem neuen Halter nicht die Belege des alten.
	out.Handovers = []portalHandover{}
	hrows, err := h.Pool.Query(r.Context(),
		`SELECT COALESCE(NULLIF(v.label,''), NULLIF(v.license_plate,''), 'Gefährt'),
		        ho.direction, ho.notes, ho.signer_name, ho.created_at
		   FROM `+recordedHandovers+` ho
		   LEFT JOIN vehicles v ON v.id = ho.vehicle_id AND v.person_id = ho.person_id
		  WHERE ho.person_id = $1
		  ORDER BY ho.created_at DESC LIMIT 50`, pid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	for hrows.Next() {
		var ph portalHandover
		if err := hrows.Scan(&ph.VehicleLabel, &ph.Direction, &ph.Notes, &ph.SignerName, &ph.CreatedAt); err != nil {
			hrows.Close()
			writeError(w, http.StatusInternalServerError, "query failed")
			return
		}
		out.Handovers = append(out.Handovers, ph)
	}
	hrows.Close()
	if hrows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	// Open total = the person's real balance (accrued rent + charges + invoiced USt
	// − payments), identical to the admin "Offener Saldo" / PersonStats.Balance. It
	// therefore also covers amounts owed but not yet invoiced — summing only open
	// invoices wrongly showed 0,00 € for a person who has never been invoiced.
	bal, err := h.outstandingByPerson(r, pid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	out.OpenTotal = round2(bal[pid])
	if out.OpenTotal < 0 {
		out.OpenTotal = 0 // credit balance → nothing to pay
	}
	if c, err := h.currentContract(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	} else if c != nil {
		out.Contract = &portalContract{Version: c.Version, Title: c.Title}
	}
	writeJSON(w, http.StatusOK, out)
}

// PortalInvoicePDF serves a person's own invoice PDF behind a valid token.
func (h *Handler) PortalInvoicePDF(w http.ResponseWriter, r *http.Request) {
	pid, ok := h.portalPerson(r)
	if !ok {
		writeError(w, http.StatusNotFound, "Link ungültig oder abgelaufen")
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	iv, found, err := h.fetchInvoice(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// Not found and not-owned are answered identically so the token can't be used
	// to probe which invoice ids exist.
	if !found || iv.PersonID != pid {
		writeError(w, http.StatusNotFound, "invoice not found")
		return
	}
	writeInvoicePDF(w, iv)
}
