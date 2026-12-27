package handlers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/preining/parkrr/internal/mail"
	"github.com/preining/parkrr/internal/models"
)

// personColumns is the shared column list for reading persons. has_flat_rate is
// derived live from the agreement records — the legacy persons.flat_rate_*
// columns are frozen (no writer remains) and must not drive the badge.
const personColumns = `id, first_name, last_name, email, phone, address, notes,
	created_at, updated_at, anonymized,
	EXISTS(SELECT 1 FROM flat_rate_periods fp WHERE fp.person_id = persons.id), no_dunning`

func scanPerson(row rowScanner) (models.Person, error) {
	var p models.Person
	err := row.Scan(&p.ID, &p.FirstName, &p.LastName, &p.Email, &p.Phone, &p.Address,
		&p.Notes, &p.CreatedAt, &p.UpdatedAt, &p.Anonymized, &p.HasFlatRate, &p.NoDunning)
	return p, err
}

// personLabelTx resolves a person's display label through the given querier —
// pass the caller's tx when one is open, so this doesn't grab a second pooled
// connection while the tx is held (which would deadlock the pool).
func personLabelTx(ctx context.Context, q rowQuerier, id int64) string {
	var name string
	_ = q.QueryRow(ctx,
		`SELECT trim(first_name || ' ' || last_name) FROM persons WHERE id=$1`, id).Scan(&name)
	return name
}

// getPerson loads a single person by id.
func (h *Handler) getPerson(ctx context.Context, id int64) (models.Person, error) {
	return scanPerson(h.Pool.QueryRow(ctx,
		`SELECT `+personColumns+` FROM persons WHERE id=$1`, id))
}

// ListPersons returns all persons.
func (h *Handler) ListPersons(w http.ResponseWriter, r *http.Request) {
	limit, offset := pageParams(r, 1000, 1000)
	// X-Total-Count lets a client notice when the 1000er-Seite abschneidet (API-29).
	h.totalCount(w, r.Context(), `SELECT count(*) FROM persons`)
	rows, err := h.Pool.Query(r.Context(),
		`SELECT `+personColumns+` FROM persons ORDER BY last_name, first_name LIMIT $1 OFFSET $2`,
		limit, offset)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()

	persons := []models.Person{}
	for rows.Next() {
		p, err := scanPerson(rows)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		persons = append(persons, p)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, persons)
}

type personRequest struct {
	FirstName string `json:"first_name"`
	LastName  string `json:"last_name"`
	Email     string `json:"email"`
	Phone     string `json:"phone"`
	Address   string `json:"address"`
	Notes     string `json:"notes"`
}

func (req *personRequest) normalize() {
	req.FirstName = trim(req.FirstName)
	req.LastName = trim(req.LastName)
	req.Email = trim(req.Email)
	req.Phone = trim(req.Phone)
	req.Address = trim(req.Address)
	req.Notes = trim(req.Notes)
}

func (req *personRequest) validate() string {
	if req.FirstName == "" && req.LastName == "" {
		return "Vor- oder Nachname ist erforderlich"
	}
	if !validNameLength(req.FirstName) || !validNameLength(req.LastName) {
		return "Name ist zu lang"
	}
	if !validEmail(req.Email) {
		return "E-Mail ist ungültig oder zu lang"
	}
	if !validPhoneLength(req.Phone) {
		return "Telefonnummer ist zu lang"
	}
	if !validAddressLength(req.Address) {
		return "Anschrift ist zu lang"
	}
	if !validNoteLength(req.Notes) {
		return "Notizen sind zu lang"
	}
	return ""
}

// CreatePerson adds a new person.
func (h *Handler) CreatePerson(w http.ResponseWriter, r *http.Request) {
	var req personRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.normalize()
	if msg := req.validate(); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	p, err := scanPerson(h.Pool.QueryRow(r.Context(),
		`INSERT INTO persons (first_name, last_name, email, phone, address, notes)
		 VALUES ($1,$2,$3,$4,$5,$6)
		 RETURNING `+personColumns,
		req.FirstName, req.LastName, req.Email, req.Phone, req.Address, req.Notes))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create person")
		return
	}
	h.auditCreated(r, "person", p.ID, "created person "+trim(p.FirstName+" "+p.LastName), map[string]any{
		"first_name": p.FirstName, "last_name": p.LastName, "email": p.Email,
		"phone": p.Phone, "address": p.Address,
	})
	writeJSON(w, http.StatusCreated, p)
}

// UpdatePerson edits an existing person.
func (h *Handler) UpdatePerson(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req personRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.normalize()
	if msg := req.validate(); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		serverError(w, r, "could not update person", err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	// Locked, so that the trail shows the values this write replaced. No row: the UPDATE
	// says below why.
	old, err := scanPerson(tx.QueryRow(r.Context(), `SELECT `+personColumns+` FROM persons WHERE id=$1 FOR NO KEY UPDATE`, id))
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		serverError(w, r, "could not update person", err)
		return
	}
	ct, err := tx.Exec(r.Context(),
		// AND NOT anonymized ist der serverseitige Riegel gegen einen gebastelten
		// PUT, der gelöschte Personendaten wieder einträgt (DSGVO Art. 17). Die
		// Oberfläche blendet das Formular aus; darauf allein darf man sich nicht
		// verlassen.
		`UPDATE persons SET first_name=$1, last_name=$2, email=$3, phone=$4,
		        address=$5, notes=$6, updated_at=now()
		 WHERE id=$7 AND NOT anonymized`,
		req.FirstName, req.LastName, req.Email, req.Phone, req.Address, req.Notes, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update person")
		return
	}
	if ct.RowsAffected() == 0 {
		// Kein Treffer heißt hier zweierlei: Person gibt es nicht ODER sie ist
		// anonymisiert und der Riegel oben hat gegriffen. Ein pauschales 404 wäre im
		// zweiten Fall falsch und verwirrend — die Person existiert ja, sie darf nur
		// nicht wiederbefüllt werden.
		var anon bool
		qerr := tx.QueryRow(r.Context(),
			`SELECT anonymized FROM persons WHERE id=$1`, id).Scan(&anon)
		switch {
		case errors.Is(qerr, pgx.ErrNoRows):
			writeError(w, http.StatusNotFound, "person not found")
		case qerr != nil:
			// Jeder ANDERE Fehler dieser Rückfrage — abgebrochener Context, Datenbank
			// weg — sagt nichts darüber aus, ob es die Person gibt. Vorher lief er in
			// dasselbe 404 wie "nicht gefunden": eine Falschaussage, die den Aufrufer
			// zur falschen Reaktion führt (löschen statt erneut versuchen).
			writeError(w, http.StatusInternalServerError, "could not update person")
		case anon:
			writeError(w, http.StatusConflict,
				"person is anonymized (DSGVO Art. 17) and cannot be edited")
		default:
			// Zeile da, nicht anonymisiert, trotzdem nicht getroffen: nur über ein
			// Rennen erreichbar. Bleibt wie bisher 404.
			writeError(w, http.StatusNotFound, "person not found")
		}
		return
	}
	newP, err := scanPerson(tx.QueryRow(r.Context(), `SELECT `+personColumns+` FROM persons WHERE id=$1`, id))
	if err != nil {
		serverError(w, r, "could not update person", err)
		return
	}
	changes := diffFields(old, newP, "updated_at", "created_at", "has_flat_rate")
	if err := h.auditChangeTx(r.Context(), tx, r, "update", "person", id, "updated person "+trim(req.FirstName+" "+req.LastName), changes); err != nil {
		serverError(w, r, "could not update person", err)
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		serverError(w, r, "could not update person", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// Scrub delivery records by the customer recorded when sending. Addresses can
// be shared and do not establish ownership of legacy or operator messages.
func anonymizeUnlinkedTraces(
	ctx context.Context, q pgx.Tx, personID int64,
) error {
	if _, err := q.Exec(ctx, `DELETE FROM waitlist WHERE person_id=$1 AND status='uebernommen' AND NOT ownership_review_required`, personID); err != nil {
		return err
	}
	if _, err := q.Exec(ctx,
		`UPDATE spot_occupancy_history
         SET vehicle_label = 'Anonymisiert', person_id = NULL
         WHERE person_id = $1`, personID); err != nil {
		return err
	}
	if err := scrubPersonMail(ctx, q, personID); err != nil {
		return err
	}
	// Ownership identifies these recipients, not the current email value.
	if _, err := q.Exec(ctx,
		`UPDATE invoice_reminders SET sent_to = 'anonymisiert'
         WHERE invoice_id IN (SELECT id FROM invoices WHERE person_id = $1)
           AND sent_to <> 'anonymisiert'`, personID); err != nil {
		return err
	}
	// Mail-Warteschlange (Ausbau 36): Empfänger, Betreff, Text und Anhang gehen; was noch
	// wartete, wird nicht mehr verschickt. Art, Zeitpunkt und Ausgang bleiben als
	// Versandnachweis wie im mail_log.
	if err := redactMailErrors(ctx, q, `SELECT id, recipient, last_error FROM mail_outbox WHERE person_id=$1 AND last_error <> ''`,
		`UPDATE mail_outbox SET last_error=$2 WHERE id=$1`, personID); err != nil {
		return err
	}
	_, err := q.Exec(ctx,
		`UPDATE mail_outbox
		    SET recipient = 'anonymisiert', subject = 'anonymisiert', body = '', attachment = NULL,
		        last_error = CASE WHEN status IN ('queued', 'sending') THEN 'Person anonymisiert, nicht gesendet' ELSE last_error END,
		        status = CASE WHEN status IN ('queued', 'sending') THEN 'failed' ELSE status END
		  WHERE person_id = $1`, personID)
	if err != nil {
		return err
	}
	// Schlüsselbuch (Ausbau 34): die Ausgabe bleibt (welches Zugangsmittel wann draußen
	// war), die Freitext-Notiz dazu kann Personenbezug tragen und geht.
	_, err = q.Exec(ctx, `UPDATE access_media_loans SET note = '' WHERE person_id = $1 AND note <> ''`, personID)
	return err
}

func scrubPersonMail(ctx context.Context, tx pgx.Tx, personID int64) error {
	if err := redactMailErrors(ctx, tx, `SELECT id, recipients, error FROM mail_log WHERE person_id=$1 AND error <> ''`,
		`UPDATE mail_log SET error=$2 WHERE id=$1`, personID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE mail_log SET person_id=NULL, recipients='anonymisiert', subject='anonymisiert' WHERE person_id=$1`, personID)
	return err
}

// redactMailErrors takes a person's addresses out of the error texts of their mails.
// Mail servers repeat the recipient in them. read returns id, recipients and text.
func redactMailErrors(ctx context.Context, tx pgx.Tx, read, write string, personID int64) error {
	rows, err := tx.Query(ctx, read, personID)
	if err != nil {
		return err
	}
	type mailFailure struct {
		ID                  int64
		Recipients, Message string
	}
	failures, err := pgx.CollectRows(rows, pgx.RowToStructByPos[mailFailure])
	if err != nil {
		return err
	}
	for _, f := range failures {
		redacted := mail.RedactAddrs(f.Message, strings.Split(f.Recipients, ","))
		if _, err := tx.Exec(ctx, write, f.ID, redacted); err != nil {
			return err
		}
	}
	return nil
}

// Reasons that keep a person from being deleted; personDeleteBlock words them.
var (
	errPersonPayments            = errors.New("recorded payments")
	errPersonLoans               = errors.New("open access loans")
	errPersonProtectedAttachment = errors.New("protected vehicle attachment")
	errPersonScopeChanged        = errors.New("vehicles changed since the confirmation")
	errPersonAcceptedContract    = errors.New("accepted contract evidence")
)

// deletePersonTx runs every deletion guard and then the deletion itself inside the
// caller's transaction. DeletePerson commits it; PersonDeleteCheck rolls it back,
// so the preview can never disagree with the real attempt.
func (h *Handler) deletePersonTx(r *http.Request, tx pgx.Tx, id int64, expect *[]int64, taken *[]deleteCheckVehicle) (openLoans string, err error) {
	ctx := r.Context()
	// BAO §132: recorded payments are money-in Grundaufzeichnungen and must be kept.
	// The payments/charges FKs cascade, so a person with a booked payment would have
	// it silently wiped on delete — block that (invoices are already FK-RESTRICTed).
	// The person lock comes before the row, as in every settlement: a mark or a booking
	// in progress finishes first, and none can join before the deletion commits.
	if e := lockInvoicePersonTx(ctx, tx, id); e != nil {
		return openLoans, e
	}
	var lockedID int64
	if e := tx.QueryRow(ctx, `SELECT id FROM persons WHERE id=$1 FOR UPDATE`, id).
		Scan(&lockedID); e != nil {
		return openLoans, e
	}
	var hasPayments bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM payments WHERE person_id=$1)`, id).Scan(&hasPayments); e != nil {
		return openLoans, e
	}
	if hasPayments {
		return openLoans, errPersonPayments
	}
	var e error
	if openLoans, e = openAccessLoans(ctx, tx, id); e != nil {
		return openLoans, e
	}
	if openLoans != "" {
		return openLoans, errPersonLoans
	}
	// Lock the vehicles before checking their attachments. A concurrent upload
	// or transfer must finish before this check or wait until deletion commits.
	if _, e := tx.Exec(ctx, `SELECT id FROM vehicles WHERE person_id=$1 ORDER BY id FOR UPDATE`, id); e != nil {
		return openLoans, e
	}
	// What the cascade takes along, read under the locks above so that the list and
	// the deletion describe the same state. The operator confirmed a specific set
	// (expect); a vehicle that joined or left since then must not go unseen.
	rows, e := tx.Query(ctx, `SELECT id, label, license_plate FROM vehicles WHERE person_id=$1 ORDER BY archived, label, id`, id)
	if e != nil {
		return openLoans, e
	}
	vehicles, e := pgx.CollectRows(rows, pgx.RowToStructByPos[deleteCheckVehicle])
	if e != nil {
		return openLoans, e
	}
	if taken != nil {
		*taken = vehicles
	}
	if expect != nil && !sameVehicleSet(vehicles, *expect) {
		return openLoans, errPersonScopeChanged
	}
	var protected bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM attachments a JOIN vehicles v ON v.id=a.vehicle_id
		WHERE (v.person_id=$1 AND `+protectedVehicleAttachment+`)
		   OR (a.owner_person_id=$1 AND (a.created_at > `+recordedOwnerSince+`) IS NOT TRUE))`, id).Scan(&protected); e != nil {
		return openLoans, e
	}
	if protected {
		return openLoans, errPersonProtectedAttachment
	}
	// The stamped PDF of an accepted contract is the evidence of the acceptance
	// (Art. 17(3)(e) GDPR). Deleting the person would cascade it away together
	// with the acceptance; anonymisation keeps it. An admin who has decided to
	// drop the evidence deletes the PDF first, then the person.
	var accepted bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM contract_acceptances
		WHERE person_id=$1 AND attachment_id IS NOT NULL)`, id).Scan(&accepted); e != nil {
		return openLoans, e
	}
	if accepted {
		return openLoans, errPersonAcceptedContract
	}
	// The cascade would also take a mark whose payment is due or missing in a closed tax year.
	if e := protectPrepaidMarksTx(ctx, tx, h.now(), "person", id); e != nil {
		return openLoans, e
	}
	if e := anonymizeUnlinkedTraces(ctx, tx, id); e != nil {
		return openLoans, e
	}
	if e := recordErasure(ctx, tx, id); e != nil {
		return openLoans, e
	}
	if _, e := tx.Exec(ctx, `DELETE FROM persons WHERE id=$1`, id); e != nil {
		return openLoans, e
	}
	return openLoans, h.auditDeletedTx(ctx, tx, r, "person", id, "Person gelöscht", map[string]any{"id": id})
}

// personDeleteScopeChanged answers a deletion whose confirmed vehicle list no
// longer matches: asking again shows the current list.
const personDeleteScopeChanged = "Die Gefährte dieser Person haben sich inzwischen geändert. Bitte erneut löschen – die Rückfrage zeigt dann den aktuellen Stand."

// sameVehicleSet reports whether the vehicles are exactly the expected ids.
func sameVehicleSet(vehicles []deleteCheckVehicle, expect []int64) bool {
	if len(vehicles) != len(expect) {
		return false
	}
	want := make(map[int64]bool, len(expect))
	for _, id := range expect {
		want[id] = true
	}
	for _, v := range vehicles {
		if !want[v.ID] {
			return false
		}
		delete(want, v.ID) // a repeated id must not stand in for a second vehicle
	}
	return true
}

// personDeleteBlock turns a refusal from deletePersonTx into the sentence the
// operator reads. ok is false for errors that are not a refusal.
func personDeleteBlock(err error, openLoans string) (msg string, ok bool) {
	var conflict *settlementConflictError
	switch {
	case errors.As(err, &conflict):
		return "Person hat eine im Voraus bezahlte Periode, die noch nicht gebucht ist. " + conflict.msg, true
	case errors.Is(err, errPersonPayments):
		return "Person hat erfasste Zahlungen und kann nicht gelöscht werden (Aufbewahrungspflicht).", true
	case errors.Is(err, errPersonLoans):
		return "Person hat noch Zugangsmittel: " + openLoans + ". Erst zurücknehmen.", true
	case errors.Is(err, errPersonScopeChanged):
		return personDeleteScopeChanged, true
	case errors.Is(err, errPersonAcceptedContract):
		return "Die Person hat einen Vertrag angenommen; das Vertrags-PDF ist der Nachweis und bleibt erhalten. Bitte anonymisieren statt löschen.", true
	case errors.Is(err, errPersonProtectedAttachment):
		return "Die Zuordnung von Gefährt-Anhängen ist ungeklärt oder verweist auf eine andere Person. Bitte vor dem Löschen prüfen.", true
	case isForeignKeyViolation(err):
		// Invoices reference the person (ON DELETE RESTRICT) for immutability —
		// a person with issued invoices must be kept (storniere statt löschen).
		return "Person hat geschützte Rechnungen, Übergabeprotokolle oder Kautionsbuchungen und kann nicht gelöscht werden.", true
	}
	return "", false
}

// DeletePerson removes a person and (via cascade) their vehicles.
func (h *Handler) DeletePerson(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// Optional: the vehicles the operator saw in the confirmation. Without a body
	// (older clients, bulk paths) the deletion runs as before.
	var in struct {
		ExpectVehicleIDs *[]int64 `json:"expect_vehicle_ids"`
	}
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var openLoans string
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		var e error
		openLoans, e = h.deletePersonTx(r, tx, id, in.ExpectVehicleIDs, nil)
		return e
	})
	if err != nil {
		if msg, blocked := personDeleteBlock(err, openLoans); blocked {
			writeError(w, http.StatusConflict, msg)
			return
		}
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "person not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete person")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// anonymizePersonTx is the erasure of one person (DSGVO Art. 17) inside the
// caller's transaction: the person row, portal links, unlinked traces, the
// identifiers of the person's archived vehicles, portal payloads, owned
// attachments and handover signatures. It records the erasure in the restore-proof
// ledger (parkrr_control.erasures) and reports how many legacy signatures and
// attachments need a manual review. pgx.ErrNoRows means "no such person or already
// anonymized".
func anonymizePersonTx(ctx context.Context, tx pgx.Tx, id int64) (signatures, attachments int, err error) {
	var updated int64
	if e := tx.QueryRow(ctx,
		`UPDATE persons
		    SET first_name = 'Anonymisiert', last_name = '#' || id,
		        email = '', phone = '', address = '', notes = '',
		        anonymized = TRUE, updated_at = now()
		  WHERE id = $1 AND NOT anonymized
		  RETURNING id`, id).
		Scan(&updated); e != nil {
		return 0, 0, e
	}
	if _, e := tx.Exec(ctx,
		`UPDATE self_service_tokens SET revoked = TRUE WHERE person_id = $1 AND NOT revoked`, id); e != nil {
		return 0, 0, e
	}
	// Die Löschung muss JEDE Tabelle erreichen, in der Personenbezug liegt — sonst
	// ist sie keine. Die vier folgenden sind mit dem Verbesserungsprogramm dazu-
	// gekommen und wurden dabei übersehen; drei davon hängen NICHT am Fremdschlüssel
	// der Person, überleben also auch ein DELETE (siehe DeletePerson).
	//
	if e := anonymizeUnlinkedTraces(ctx, tx, id); e != nil {
		return 0, 0, e
	}
	if e := anonymizeArchivedVehicles(ctx, tx, id); e != nil {
		return 0, 0, e
	}
	// portal_requests: die payload trägt bei contact_update die GEWÜNSCHTE neue
	// Adresse im Klartext — also genau die Daten, die hier verschwinden sollen. Die
	// Zeile selbst bleibt als Vorgang stehen, ihr Inhalt nicht.
	if _, e := tx.Exec(ctx,
		`UPDATE portal_requests SET payload = '{}'::jsonb
		  WHERE person_id = $1 AND payload <> '{}'::jsonb`, id); e != nil {
		return 0, 0, e
	}
	// attachments: Verträge, Typenscheine, Gutachten — Dokumente ÜBER die Person.
	// Anders als das Übergabeprotokoll sind sie kein Beleg über die Sache, sondern
	// eine Sammlung personenbezogener Unterlagen; sie werden entfernt, nicht geleert.
	// Getroffen wird nach dem beim Hochladen festgeschriebenen Halter
	// (owner_person_id, PRT-01), nicht nach dem heutigen des Gefährts: sonst
	// blieben die Unterlagen eines Vorbesitzers stehen, und die des neuen Halters
	// verschwänden mit der Löschung eines anderen.
	// Ausgenommen ist das gestempelte PDF einer angenommenen Vertragsfassung: es ist
	// der Nachweis der Annahme und bleibt zur Geltendmachung oder Abwehr von
	// Rechtsansprüchen erhalten (Art. 17 Abs. 3 lit. e DSGVO).
	if _, e := tx.Exec(ctx,
		`DELETE FROM attachments WHERE id IN (SELECT id FROM `+recordedAttachments+` a
		  WHERE `+attachmentBelongsToPerson+`
		    AND NOT EXISTS (SELECT 1 FROM contract_acceptances ca WHERE ca.attachment_id = a.id))`, id); e != nil {
		return 0, 0, e
	}
	// Übergabeprotokolle sind seit Migration 051 unveränderlich. SET LOCAL öffnet
	// den ENGEN Schalter aus 056, der ausschließlich signer_name und signature
	// freigibt — nicht parkrr.purge, der jede Unveränderlichkeit aushebeln würde.
	// LOCAL heißt: nur in dieser Transaktion, sie endet mit ihr.
	if _, e := tx.Exec(ctx, `SET LOCAL parkrr.anonymize = 'on'`); e != nil {
		return 0, 0, e
	}
	// Der Beleg BLEIBT ein Beleg: Richtung, Datum, Zustandsnotizen und der Bezug
	// zum Gefährt sind der Nachweis über die Sache, nicht über die Person, und
	// gehören zur Aufbewahrung. Entfernt wird, wer unterschrieben hat — nach dem
	// beim Anlegen festgeschriebenen Halter (PRT-01), nicht nach dem heutigen.
	if _, e := tx.Exec(ctx,
		`UPDATE handover_protocols
		    SET signer_name = 'Anonymisiert', signature = NULL
		  WHERE person_id = $1 AND created_at > `+recordedOwnerSince+`
		    AND (signer_name <> 'Anonymisiert' OR signature IS NOT NULL)`, id); e != nil {
		return 0, 0, e
	}
	// Legacy snapshots may identify the upgrade-day owner only. Count records
	// associated with either the snapshot or the person's current vehicle for review.
	if e := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM handover_protocols hp JOIN vehicles v ON v.id=hp.vehicle_id
		  WHERE (hp.person_id=$1 OR v.person_id=$1) AND (hp.created_at > `+recordedOwnerSince+`) IS NOT TRUE
		    AND (hp.signer_name NOT IN ('','Anonymisiert') OR hp.signature IS NOT NULL)),
		(SELECT count(*) FROM attachments a JOIN vehicles v ON v.id=a.vehicle_id
		  WHERE (a.owner_person_id=$1 OR v.person_id=$1) AND (a.created_at > `+recordedOwnerSince+`) IS NOT TRUE)`, id).
		Scan(&signatures, &attachments); e != nil {
		return 0, 0, e
	}
	if e := recordErasure(ctx, tx, id); e != nil {
		return 0, 0, e
	}
	return signatures, attachments, nil
}

// recordErasure notes an anonymisation or deletion in the restore-proof ledger
// (migration 095), so a restore of an older backup re-applies it.
func recordErasure(ctx context.Context, tx pgx.Tx, personID int64) error {
	_, err := tx.Exec(ctx,
		`INSERT INTO parkrr_control.erasures (person_id) VALUES ($1) ON CONFLICT (person_id) DO NOTHING`, personID)
	return err
}

// anonymizeArchivedVehicles blanks the identifiers of the person's ARCHIVED
// vehicles (label, license plate, notes), removes their gallery photos and empties
// the free-text notes of history entries recorded while the person owned a vehicle
// that is archived now, whoever owns it today. Active vehicles keep label and
// plate: they still stand in the hall and the staff must recognize them. A vehicle
// archived after the erasure is scrubbed by the trigger of migration 096. Invoices keep their frozen texts (BAO §132), and
// handover protocols and their photos stay as the record about the vehicle.
func anonymizeArchivedVehicles(ctx context.Context, tx pgx.Tx, personID int64) error {
	// History notes and photos carry the owner recorded when they were written
	// (migration 090): match on that, with the vehicle archived now. A note of a
	// former owner of a vehicle that changed hands is erased with that owner.
	const archived = `(SELECT id FROM vehicles WHERE archived)`
	for _, q := range []string{
		`WITH due AS (SELECT id FROM vehicles WHERE person_id = $1 AND archived
		    AND (label <> 'Anonymisiert' OR license_plate <> '' OR notes <> '') ORDER BY id FOR NO KEY UPDATE)
		 UPDATE vehicles v SET label = 'Anonymisiert', license_plate = '', notes = '', updated_at = now()
		  FROM due WHERE v.id = due.id`,
		`DELETE FROM vehicle_photos WHERE handover_id IS NULL AND owner_person_id = $1
		    AND vehicle_id IN ` + archived,
		`UPDATE vehicle_status_history SET note = '' WHERE note <> '' AND owner_person_id = $1
		    AND vehicle_id IN ` + archived,
		`UPDATE vehicle_pauses SET note = '' WHERE note <> '' AND owner_person_id = $1
		    AND vehicle_id IN ` + archived,
		`UPDATE service_task_log SET note = '' WHERE note <> '' AND owner_person_id = $1
		    AND vehicle_id IN ` + archived,
	} {
		if _, err := tx.Exec(ctx, q, personID); err != nil {
			return err
		}
	}
	return nil
}

// AnonymizePerson löscht die personenbezogenen Daten im lebenden Stammsatz
// (DSGVO Art. 17), lässt die Zeile und alles daran Hängende aber bestehen.
//
// Warum nicht einfach löschen: invoices.person_id ist FK-RESTRICTed und Belege sind
// sieben Jahre aufbewahrungspflichtig (BAO §132) — DeletePerson lehnt eine Person mit
// Rechnungen darum ab. Anonymisieren ist der Ausweg aus dieser Sackgasse: die
// Buchhaltung bleibt vollständig, die Personenbeziehung verschwindet.
//
// Die eingefrorenen Rechnungs-Snapshots (invoices.buyer_snapshot, beim Ausstellen mit
// Name und Adresse festgeschrieben) bleiben ABSICHTLICH unangetastet. Sie sind Teil
// des Belegs; sie nachträglich zu ändern hieße, ein aufbewahrungspflichtiges Dokument
// zu verfälschen. Art. 17 Abs. 3 lit. b DSGVO nimmt genau solche gesetzlichen
// Aufbewahrungspflichten von der Löschpflicht aus.
//
// Unumkehrbar. Wirkt nur einmal (WHERE NOT anonymized).
func (h *Handler) AnonymizePerson(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// Der Platzhalter bleibt eindeutig und stabil, damit Listen und Verweise weiter
	// etwas Anzeigbares haben, ohne wieder auf eine Person zu zeigen.
	// Anonymize the person AND revoke their self-service portal links in ONE
	// transaction: a live magic link would still expose the (now-scrubbed) record, so
	// the scrub and the revocation must commit or roll back together (findings H-05,
	// atomicity). Die Löschung reicht jetzt bis zur UNTERSCHRIFT: signer_name und das
	// gezeichnete Bild im Übergabeprotokoll sind der personenbezogenste Datenpunkt der
	// Anwendung, und sie blieben bisher stehen (Hundert 39). Was NICHT mit gelöscht
	// wird und warum, steht unten am UPDATE.
	type retainedLegacy struct {
		Signatures  int `json:"signatures"`
		Attachments int `json:"attachments"`
	}
	var retained retainedLegacy
	txErr := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		var e error
		if retained.Signatures, retained.Attachments, e = anonymizePersonTx(r.Context(), tx, id); e != nil {
			return e
		}
		summary := "Personendaten anonymisiert (DSGVO Art. 17) — Belege bleiben aufbewahrungspflichtig erhalten"
		if retained.Signatures+retained.Attachments > 0 {
			summary += fmt.Sprintf(". Historische Zuordnung prüfen: %d Unterschriften, %d Anhänge.", retained.Signatures, retained.Attachments)
		}
		return h.auditChangeTx(r.Context(), tx, r, "anonymize", "person", id, summary, auditSnapshot(map[string]any{"anonymized": true}))
	})
	if errors.Is(txErr, pgx.ErrNoRows) {
		// Kein Treffer heißt: Person existiert nicht ODER war schon anonymisiert.
		// Für den Aufrufer sind das zwei verschiedene Antworten.
		var exists, already bool
		qerr := h.Pool.QueryRow(r.Context(),
			`SELECT TRUE, anonymized FROM persons WHERE id=$1`, id).Scan(&exists, &already)
		switch {
		case errors.Is(qerr, pgx.ErrNoRows):
			writeError(w, http.StatusNotFound, "person not found")
		case qerr != nil:
			// Nur "keine Zeile" heißt "gibt es nicht". Ein abgebrochener Context oder
			// eine weggebrochene Datenbank lief vorher ebenfalls in 404 — der Aufrufer
			// hätte daraus geschlossen, die Person sei weg, statt es zu wiederholen.
			writeError(w, http.StatusInternalServerError, "could not anonymize person")
		case already:
			writeError(w, http.StatusConflict, "person is already anonymized")
		default:
			writeError(w, http.StatusInternalServerError, "could not anonymize person")
		}
		return
	}
	if txErr != nil {
		writeError(w, http.StatusInternalServerError, "could not anonymize person")
		return
	}
	p, gerr := h.getPerson(r.Context(), id)
	if gerr != nil {
		writeJSON(w, http.StatusOK, map[string]any{"status": "anonymized", "retained_legacy": retained})
		return
	}
	writeJSON(w, http.StatusOK, struct {
		models.Person
		Retained retainedLegacy `json:"retained_legacy"`
	}{p, retained})
}
