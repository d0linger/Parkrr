package handlers

import (
	"context"
	"errors"
	"fmt"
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
	old, _ := h.getPerson(r.Context(), id)
	ct, err := h.Pool.Exec(r.Context(),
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
		qerr := h.Pool.QueryRow(r.Context(),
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
	newP, _ := h.getPerson(r.Context(), id)
	changes := diffFields(old, newP, "updated_at", "created_at", "has_flat_rate")
	h.auditChange(r, "update", "person", id, "updated person "+trim(req.FirstName+" "+req.LastName), changes)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// Scrub delivery records by the customer recorded when sending. Addresses can
// be shared and do not establish ownership of legacy or operator messages.
func anonymizeUnlinkedTraces(
	ctx context.Context, q pgx.Tx, personID int64,
) error {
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
	// Mail-Warteschlange (Ausbau 36): Empfänger, Text und Anhang gehen; was noch
	// wartete, wird nicht mehr verschickt. Art, Zeitpunkt und Ausgang bleiben als
	// Versandnachweis wie im mail_log.
	_, err := q.Exec(ctx,
		`UPDATE mail_outbox
		    SET recipient = 'anonymisiert', body = '', attachment = NULL,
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
	rows, err := tx.Query(ctx, `SELECT id, recipients, error FROM mail_log WHERE person_id=$1 AND error <> ''`, personID)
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
		if _, err := tx.Exec(ctx, `UPDATE mail_log SET error=$2 WHERE id=$1`, f.ID, redacted); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE mail_log SET person_id=NULL, recipients='anonymisiert', subject='anonymisiert' WHERE person_id=$1`, personID)
	return err
}

// DeletePerson removes a person and (via cascade) their vehicles.
func (h *Handler) DeletePerson(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	// BAO §132: recorded payments are money-in Grundaufzeichnungen and must be kept.
	// The payments/charges FKs cascade, so a person with a booked payment would have
	// it silently wiped on delete — block that (invoices are already FK-RESTRICTed).
	var hasPayments bool
	if err := h.Pool.QueryRow(r.Context(),
		`SELECT EXISTS(SELECT 1 FROM payments WHERE person_id=$1)`, id).Scan(&hasPayments); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete person")
		return
	}
	if hasPayments {
		writeError(w, http.StatusConflict,
			"Person hat erfasste Zahlungen und kann nicht gelöscht werden (Aufbewahrungspflicht).")
		return
	}
	if open, err := h.openAccessLoans(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete person")
		return
	} else if open != "" {
		writeError(w, http.StatusConflict, "Person hat noch Zugangsmittel: "+open+". Erst zurücknehmen.")
		return
	}
	// RETURNING captures who was deleted, atomically with the delete — once the row
	// is gone an id-only audit entry could never be resolved back to a person.
	//
	// Lock the person while scrubbing retained operational records and deleting the account.
	var delFirst, delLast, delEmail string
	errProtectedAttachment := errors.New("protected vehicle attachment")
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		var lockedID int64
		if e := tx.QueryRow(r.Context(), `SELECT id FROM persons WHERE id=$1 FOR UPDATE`, id).
			Scan(&lockedID); e != nil {
			return e
		}
		// Lock the vehicles before checking their attachments. A concurrent upload
		// or transfer must finish before this check or wait until deletion commits.
		if _, e := tx.Exec(r.Context(), `SELECT id FROM vehicles WHERE person_id=$1 ORDER BY id FOR UPDATE`, id); e != nil {
			return e
		}
		var protected bool
		if e := tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM attachments a JOIN vehicles v ON v.id=a.vehicle_id
			WHERE (v.person_id=$1 AND a.owner_person_id<>$1) OR
			      ((a.owner_person_id=$1 OR v.person_id=$1) AND (a.created_at > `+recordedOwnerSince+`) IS NOT TRUE))`, id).Scan(&protected); e != nil {
			return e
		}
		if protected {
			return errProtectedAttachment
		}
		if e := anonymizeUnlinkedTraces(r.Context(), tx, id); e != nil {
			return e
		}
		return tx.QueryRow(r.Context(),
			`DELETE FROM persons WHERE id = $1 RETURNING first_name, last_name, email`, id).
			Scan(&delFirst, &delLast, &delEmail)
	})
	if err != nil {
		if errors.Is(err, errProtectedAttachment) {
			writeError(w, http.StatusConflict, "Die Zuordnung von Gefährt-Anhängen ist ungeklärt oder verweist auf eine andere Person. Bitte vor dem Löschen prüfen.")
			return
		}
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "person not found")
			return
		}
		if isForeignKeyViolation(err) {
			// Invoices reference the person (ON DELETE RESTRICT) for immutability —
			// a person with issued invoices must be kept (storniere statt löschen).
			writeError(w, http.StatusConflict,
				"Person hat geschützte Rechnungen, Übergabeprotokolle oder Kautionsbuchungen und kann nicht gelöscht werden.")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete person")
		return
	}
	name := strings.TrimSpace(delFirst + " " + delLast)
	h.auditDeleted(r, "person", id, "deleted person "+name, map[string]any{
		"first_name": delFirst, "last_name": delLast, "email": delEmail,
	})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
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
	var wasAnon bool
	type retainedLegacy struct {
		Signatures  int `json:"signatures"`
		Attachments int `json:"attachments"`
	}
	var retained retainedLegacy
	txErr := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		if e := tx.QueryRow(r.Context(),
			`WITH prev AS (SELECT anonymized FROM persons WHERE id=$1)
			 UPDATE persons
			    SET first_name = 'Anonymisiert', last_name = '#' || id,
			        email = '', phone = '', address = '', notes = '',
			        anonymized = TRUE, updated_at = now()
			  WHERE id = $1 AND NOT anonymized
			  RETURNING (SELECT anonymized FROM prev)`, id).
			Scan(&wasAnon); e != nil {
			return e
		}
		if _, e := tx.Exec(r.Context(),
			`UPDATE self_service_tokens SET revoked = TRUE WHERE person_id = $1 AND NOT revoked`, id); e != nil {
			return e
		}
		// Die Löschung muss JEDE Tabelle erreichen, in der Personenbezug liegt — sonst
		// ist sie keine. Die vier folgenden sind mit dem Verbesserungsprogramm dazu-
		// gekommen und wurden dabei übersehen; drei davon hängen NICHT am Fremdschlüssel
		// der Person, überleben also auch ein DELETE (siehe DeletePerson).
		//
		if e := anonymizeUnlinkedTraces(r.Context(), tx, id); e != nil {
			return e
		}
		// portal_requests: die payload trägt bei contact_update die GEWÜNSCHTE neue
		// Adresse im Klartext — also genau die Daten, die hier verschwinden sollen. Die
		// Zeile selbst bleibt als Vorgang stehen, ihr Inhalt nicht.
		if _, e := tx.Exec(r.Context(),
			`UPDATE portal_requests SET payload = '{}'::jsonb
			  WHERE person_id = $1 AND payload <> '{}'::jsonb`, id); e != nil {
			return e
		}
		// attachments: Verträge, Typenscheine, Gutachten — Dokumente ÜBER die Person.
		// Anders als das Übergabeprotokoll sind sie kein Beleg über die Sache, sondern
		// eine Sammlung personenbezogener Unterlagen; sie werden entfernt, nicht geleert.
		// Getroffen wird nach dem beim Hochladen festgeschriebenen Halter
		// (owner_person_id, PRT-01), nicht nach dem heutigen des Gefährts: sonst
		// blieben die Unterlagen eines Vorbesitzers stehen, und die des neuen Halters
		// verschwänden mit der Löschung eines anderen.
		if _, e := tx.Exec(r.Context(),
			`DELETE FROM attachments WHERE id IN (SELECT id FROM `+recordedAttachments+` a
			  WHERE `+attachmentBelongsToPerson+`)`, id); e != nil {
			return e
		}
		// Übergabeprotokolle sind seit Migration 051 unveränderlich. SET LOCAL öffnet
		// den ENGEN Schalter aus 056, der ausschließlich signer_name und signature
		// freigibt — nicht parkrr.purge, der jede Unveränderlichkeit aushebeln würde.
		// LOCAL heißt: nur in dieser Transaktion, sie endet mit ihr.
		if _, e := tx.Exec(r.Context(), `SET LOCAL parkrr.anonymize = 'on'`); e != nil {
			return e
		}
		// Der Beleg BLEIBT ein Beleg: Richtung, Datum, Zustandsnotizen und der Bezug
		// zum Gefährt sind der Nachweis über die Sache, nicht über die Person, und
		// gehören zur Aufbewahrung. Entfernt wird, wer unterschrieben hat — nach dem
		// beim Anlegen festgeschriebenen Halter (PRT-01), nicht nach dem heutigen.
		if _, e := tx.Exec(r.Context(),
			`UPDATE handover_protocols
			    SET signer_name = 'Anonymisiert', signature = NULL
			  WHERE person_id = $1 AND created_at > `+recordedOwnerSince+`
			    AND (signer_name <> 'Anonymisiert' OR signature IS NOT NULL)`, id); e != nil {
			return e
		}
		// Legacy snapshots may identify the upgrade-day owner only. Count records
		// associated with either the snapshot or the person's current vehicle for review.
		return tx.QueryRow(r.Context(), `SELECT
			(SELECT count(*) FROM handover_protocols hp JOIN vehicles v ON v.id=hp.vehicle_id
			  WHERE (hp.person_id=$1 OR v.person_id=$1) AND (hp.created_at > `+recordedOwnerSince+`) IS NOT TRUE
			    AND (hp.signer_name NOT IN ('','Anonymisiert') OR hp.signature IS NOT NULL)),
			(SELECT count(*) FROM attachments a JOIN vehicles v ON v.id=a.vehicle_id
			  WHERE (a.owner_person_id=$1 OR v.person_id=$1) AND (a.created_at > `+recordedOwnerSince+`) IS NOT TRUE)`, id).
			Scan(&retained.Signatures, &retained.Attachments)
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
	// Der Eintrag hält NUR fest, DASS anonymisiert wurde — bewusst ohne die gelöschten
	// Werte: audit_log ist append-only und wird sieben Jahre aufbewahrt. (Treckrr
	// schreibt hier den alten Namen; hier bewusst nicht übernommen.)
	summary := "Personendaten anonymisiert (DSGVO Art. 17) — Belege bleiben aufbewahrungspflichtig erhalten"
	if retained.Signatures+retained.Attachments > 0 {
		summary += fmt.Sprintf(". Historische Zuordnung prüfen: %d Unterschriften, %d Anhänge.", retained.Signatures, retained.Attachments)
	}
	h.auditChange(r, "anonymize", "person", id, summary, auditSnapshot(map[string]any{"anonymized": true}))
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
