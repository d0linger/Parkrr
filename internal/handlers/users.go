package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// ListUsers returns all users (admin only).
func (h *Handler) ListUsers(w http.ResponseWriter, r *http.Request) {
	rows, err := h.Pool.Query(r.Context(),
		`SELECT id, username, email, is_admin, role, totp_enabled, disabled, created_at, updated_at
		 FROM users ORDER BY username`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	defer rows.Close()

	users := []models.User{}
	for rows.Next() {
		var u models.User
		if err := rows.Scan(&u.ID, &u.Username, &u.Email, &u.IsAdmin, &u.Role,
			&u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.UpdatedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "scan failed")
			return
		}
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, users)
}

type userRequest struct {
	Username string `json:"username"`
	Email    string `json:"email"`
	Password string `json:"password"`
	Role     string `json:"role"`
	// Zeiger, nicht bool: ein Client, der das Feld weglässt (jeder ältere), würde
	// sonst bei jedem Speichern ein deaktiviertes Konto wieder freischalten.
	Disabled *bool `json:"disabled"`
}

func normalizeRole(role string) (string, bool) {
	role = trim(role)
	if role == "" {
		role = models.RoleEditor
	}
	if !models.ValidRoles[role] {
		return "", false
	}
	return role, true
}

// CreateUser adds a new user (admin only).
func (h *Handler) CreateUser(w http.ResponseWriter, r *http.Request) {
	var req userRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Username = trim(req.Username)
	req.Email = trim(req.Email)
	if !validUsernameLength(req.Username) {
		writeError(w, http.StatusBadRequest, "Benutzername ist erforderlich (höchstens 100 Zeichen)")
		return
	}
	if !validPasswordLength(req.Password) {
		writeError(w, http.StatusBadRequest, "Das Passwort muss zwischen 8 und 72 Zeichen lang sein (Umlaute und Sonderzeichen zählen doppelt)")
		return
	}
	if !validEmail(req.Email) {
		writeError(w, http.StatusBadRequest, "E-Mail ist ungültig oder zu lang")
		return
	}
	if h.rejectBreachedPassword(w, r, req.Password) {
		return
	}
	role, ok := normalizeRole(req.Role)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid role")
		return
	}
	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not hash password")
		return
	}
	var u models.User
	err = h.Pool.QueryRow(r.Context(),
		`INSERT INTO users (username, email, password_hash, role, is_admin)
		 VALUES ($1, $2, $3, $4, $5)
		 RETURNING id, username, email, is_admin, role, totp_enabled, disabled, created_at, updated_at`,
		req.Username, req.Email, hash, role, role == models.RoleAdmin,
	).Scan(&u.ID, &u.Username, &u.Email, &u.IsAdmin, &u.Role, &u.TOTPEnabled, &u.Disabled,
		&u.CreatedAt, &u.UpdatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "username already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not create user")
		return
	}
	h.auditCreated(r, "user", u.ID, "created user "+u.Username+" ("+u.Role+")",
		map[string]any{"username": u.Username, "email": u.Email, "role": u.Role, "is_admin": u.IsAdmin})
	writeJSON(w, http.StatusCreated, u)
}

// UpdateUser edits a user; password is only changed when provided (admin only).
func (h *Handler) UpdateUser(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var req userRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Username = trim(req.Username)
	req.Email = trim(req.Email)
	if !validUsernameLength(req.Username) {
		writeError(w, http.StatusBadRequest, "Benutzername ist erforderlich (höchstens 100 Zeichen)")
		return
	}
	if !validEmail(req.Email) {
		writeError(w, http.StatusBadRequest, "E-Mail ist ungültig oder zu lang")
		return
	}
	role, ok := normalizeRole(req.Role)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid role")
		return
	}

	// Sich selbst auszusperren ist irreversibel, sobald man der letzte Admin ist —
	// dieselbe Logik wie beim Löschen des eigenen Kontos (API-31).
	if req.Disabled != nil && *req.Disabled {
		if cur, ok := auth.UserFrom(r.Context()); ok && cur.ID == id {
			writeError(w, http.StatusConflict, "you cannot disable your own account")
			return
		}
	}

	// Validate an optional password change up front, before any database
	// work (an empty password means "keep the current one").
	if req.Password != "" {
		if !validPasswordLength(req.Password) {
			writeError(w, http.StatusBadRequest, "Das Passwort muss zwischen 8 und 72 Zeichen lang sein (Umlaute und Sonderzeichen zählen doppelt)")
			return
		}
		if h.rejectBreachedPassword(w, r, req.Password) {
			return
		}
	}

	// The last-admin check and the role change must be atomic: two concurrent
	// demotions could each observe >1 admin and race to zero. Do the check (which
	// locks the admin rows) and the UPDATE in one transaction (finding SH-04).
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update user")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()

	// Prevent demoting the last admin. adminsRemaining locks the admin rows, so a
	// concurrent demotion/deletion blocks until we commit (fail-closed: abort on
	// any query error rather than assuming "not last").
	// Deaktivieren sperrt den Zugang genauso vollständig wie eine Degradierung ihn
	// entzieht — der Schutz vor "null Admins" muss deshalb BEIDE Wege abdecken.
	// (Sperren ist die reversible Alternative zum Löschen: DeleteUser nullt über
	// ON DELETE SET NULL die Urheberschaft auf Rechnungen, Zahlungen, Stornos und
	// Übergabeprotokollen, siehe Migration 052.)
	disabling := req.Disabled != nil && *req.Disabled
	if role != models.RoleAdmin || disabling {
		count, targetIsAdmin, aerr := adminsRemaining(r.Context(), tx, id, h.PasskeyOnly)
		if aerr != nil {
			writeError(w, http.StatusInternalServerError, "could not update user")
			return
		}
		if targetIsAdmin && count <= 1 {
			msg := "cannot demote the last remaining admin"
			if role == models.RoleAdmin {
				msg = "cannot disable the last remaining admin"
			}
			writeError(w, http.StatusConflict, msg)
			return
		}
	}

	var old models.User
	if err := tx.QueryRow(r.Context(),
		`SELECT id, username, email, role, is_admin, disabled FROM users WHERE id=$1 FOR UPDATE`, id).
		Scan(&old.ID, &old.Username, &old.Email, &old.Role, &old.IsAdmin, &old.Disabled); err != nil {
		// A missing user must 404, not silently "succeed": the UPDATE below would
		// affect 0 rows yet still return 200 with a fabricated audit entry.
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "user not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	// The environment admin (PARKRR_ADMIN_USERNAME) is re-promoted on every start
	// and re-created if renamed away. A demotion or rename here would only look
	// effective until the next restart, so refuse it with an explanation; locking
	// the account (disabled) does survive a restart and stays allowed.
	if h.isBootstrapAdmin(old.Username) &&
		(role != models.RoleAdmin || !sameLoginName(req.Username, old.Username)) {
		writeError(w, http.StatusConflict, bootstrapAdminMsg)
		return
	}

	isAdmin := role == models.RoleAdmin
	disabled := old.Disabled
	if req.Disabled != nil {
		disabled = *req.Disabled
	}
	if req.Password != "" {
		hash, err := auth.HashPassword(req.Password)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not hash password")
			return
		}
		if _, err := tx.Exec(r.Context(),
			`UPDATE users SET username=$1, email=$2, role=$3, is_admin=$4, password_hash=$5, disabled=$6, updated_at=now()
			 WHERE id=$7`, req.Username, req.Email, role, isAdmin, hash, disabled, id); err != nil {
			handleUserUpdateErr(w, err)
			return
		}
		// An admin-forced password change must sign the user out everywhere so
		// the old credentials can no longer ride an existing session.
		if _, err := tx.Exec(r.Context(), `DELETE FROM sessions WHERE user_id=$1`, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update user")
			return
		}
		if err := auth.RevokeCredentialBoundLinksTx(r.Context(), tx, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update user")
			return
		}
	} else {
		if _, err := tx.Exec(r.Context(),
			`UPDATE users SET username=$1, email=$2, role=$3, is_admin=$4, disabled=$5, updated_at=now()
			 WHERE id=$6`, req.Username, req.Email, role, isAdmin, disabled, id); err != nil {
			handleUserUpdateErr(w, err)
			return
		}
	}
	// Die Sitzungsauflösung prüft disabled bereits pro Request; die Zeilen trotzdem
	// zu löschen hält die sessions-Tabelle ehrlich (kein "aktiver" Eintrag für ein
	// gesperrtes Konto) und ist die zweite Verteidigungslinie, falls diese Prüfung
	// je verloren geht.
	if disabled && !old.Disabled {
		if _, err := tx.Exec(r.Context(), `DELETE FROM sessions WHERE user_id=$1`, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update user")
			return
		}
		if err := auth.RevokeCredentialBoundLinksTx(r.Context(), tx, id); err != nil {
			writeError(w, http.StatusInternalServerError, "could not update user")
			return
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not update user")
		return
	}
	newU := old
	newU.Username, newU.Email, newU.Role, newU.IsAdmin = req.Username, req.Email, role, isAdmin
	newU.Disabled = disabled
	changes := diffFields(old, newU, "created_at", "updated_at", "id", "totp_enabled", "is_admin")
	if req.Password != "" {
		if changes == nil {
			changes = map[string]any{}
		}
		changes["password"] = map[string]any{"old": "•••", "new": "•••"}
	}
	h.auditChange(r, "update", "user", id, "updated user "+req.Username+" ("+role+")", changes)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// bootstrapAdminMsg explains why the environment admin cannot be demoted, renamed
// or deleted in the app.
const bootstrapAdminMsg = "Dieses Konto ist das Start-Admin-Konto aus PARKRR_ADMIN_USERNAME und wird bei jedem Neustart wieder Administrator (bzw. neu angelegt). Zum Entziehen des Zugangs das Konto sperren oder die Umgebungsvariable ändern."

// isBootstrapAdmin reports whether username is the environment admin account.
func (h *Handler) isBootstrapAdmin(username string) bool {
	return h.BootstrapAdminUsername != "" && sameLoginName(username, h.BootstrapAdminUsername)
}

// sameLoginName compares two user names the way the bootstrap lookup does
// (lower(username) = lower($1)). strings.EqualFold is wider: it treats "ſ" as "s",
// so a rename it accepts could make the next start miss the account and create a
// second admin.
func sameLoginName(a, b string) bool {
	return strings.ToLower(a) == strings.ToLower(b) //nolint:staticcheck // SA6005: EqualFold is the wider rule this must not use
}

// DeleteUser removes a user (admin only); refuses to delete self or last admin.
func (h *Handler) DeleteUser(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	if cur, ok := auth.UserFrom(r.Context()); ok && cur.ID == id {
		writeError(w, http.StatusConflict, "you cannot delete your own account")
		return
	}
	// Lock the admin rows and delete atomically so two concurrent deletions
	// (or a delete racing a demotion) cannot both pass the last-admin check and
	// leave zero admins (finding SH-04).
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete user")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	count, targetIsAdmin, aerr := adminsRemaining(r.Context(), tx, id, h.PasskeyOnly)
	if aerr != nil {
		writeError(w, http.StatusInternalServerError, "could not delete user")
		return
	}
	if h.BootstrapAdminUsername != "" {
		var name string
		if err := tx.QueryRow(r.Context(), `SELECT username FROM users WHERE id=$1`, id).Scan(&name); err == nil &&
			h.isBootstrapAdmin(name) {
			writeError(w, http.StatusConflict, bootstrapAdminMsg)
			return
		}
	}
	if targetIsAdmin && count <= 1 {
		writeError(w, http.StatusConflict, "cannot delete the last remaining admin")
		return
	}
	// Identify the account afterwards. The password hash is deliberately NOT read;
	// the redaction layer would mask it anyway, but it must not travel at all.
	var delUser, delEmail, delRole string
	if err := tx.QueryRow(r.Context(),
		`DELETE FROM users WHERE id = $1 RETURNING username, email, role`, id).
		Scan(&delUser, &delEmail, &delRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "user not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not delete user")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not delete user")
		return
	}
	h.auditDeleted(r, "user", id, "deleted user "+delUser,
		map[string]any{"username": delUser, "email": delEmail, "role": delRole})
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// ResetUserTOTP disables a user's 2FA and removes their recovery codes so they
// can re-enroll (admin only). Useful when a user loses their authenticator.
func (h *Handler) ResetUserTOTP(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var username string
	if err := h.Pool.QueryRow(r.Context(),
		`SELECT username FROM users WHERE id=$1`, id).Scan(&username); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "user not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	// TOTP-Reset und das Entfernen ALLER zweiten Faktoren laufen in EINER
	// Transaktion: nicht nur die TOTP-Backup-Codes, sondern auch registrierte
	// WebAuthn-Passkeys (PR #127). Atomar und fehlergeprüft — sonst quittiert ein
	// fehlgeschlagenes DELETE (Timeout, Deadlock) den Reset trotzdem als Erfolg und
	// lässt einen gültigen Passkey als zweiten Faktor stehen (Code-Review).
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	if h.PasskeyOnly {
		count, targetIsAdmin, err := adminsRemaining(r.Context(), tx, id, true)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not check remaining admins")
			return
		}
		if targetIsAdmin && count <= 1 {
			writeError(w, http.StatusConflict, "Der letzte anmeldefähige Administrator muss seinen Passkey behalten.")
			return
		}
	}
	// Auch eine halb begonnene TOTP-Einrichtung verwerfen (AUTH-04): sonst fände
	// ein TOTPEnable, das vor dem Reset lief und auf die Zeilensperre wartet, nach
	// dem Commit noch ein gültiges pending_totp_secret und schaltete 2FA mit dem
	// Geheimnis des Angreifers wieder ein. Der Fehlversuchszähler (AUTH-03) wird
	// mit zurückgesetzt — der Admin-Reset ist der vorgesehene Weg aus der Sperre.
	var prevTOTP bool
	if err := tx.QueryRow(r.Context(),
		`WITH prev AS (SELECT totp_enabled FROM users WHERE id=$1)
		 UPDATE users SET totp_enabled=FALSE, totp_secret='',
		        pending_totp_secret='', pending_totp_nonce='', pending_totp_expires_at=NULL,
		        totp_failures=0, totp_locked_until=NULL, last_totp_step=0, updated_at=now()
		  WHERE id=$1
		 RETURNING (SELECT totp_enabled FROM prev)`,
		id).Scan(&prevTOTP); err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM totp_backup_codes WHERE user_id=$1`, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	pkDel, err := tx.Exec(r.Context(), `DELETE FROM webauthn_credentials WHERE user_id=$1`, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	// Revoke active sessions: an administrative 2FA reset indicates account
	// recovery or factor revocation, so all active sessions must be terminated.
	if _, err := tx.Exec(r.Context(), `DELETE FROM sessions WHERE user_id=$1`, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	if err := auth.RevokeCredentialBoundLinksTx(r.Context(), tx, id); err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "could not reset two-factor")
		return
	}
	// Die Zahl entfernter Passkeys mit auditieren, damit der Trail die Entfernung
	// des zweiten Faktors belegt und nicht nur den TOTP-Übergang.
	h.auditChange(r, "update", "user", id,
		fmt.Sprintf("reset 2FA for %s (%d Passkey(s) entfernt)", username, pkDel.RowsAffected()),
		diffFields(map[string]any{"two_factor_active": prevTOTP}, map[string]any{"two_factor_active": false}))
	writeJSON(w, http.StatusOK, map[string]string{"status": "reset"})
}

// adminsRemaining locks every admin row (FOR UPDATE, ordered by id so concurrent
// callers acquire the locks in the same order and serialize instead of
// deadlocking), then returns the count of admins who can actually still sign in
// and whether id is one of them. Run inside the caller's transaction, this makes
// the last-admin check and the following demotion/deletion atomic: a racing
// operation blocks on the locked rows until we commit, then sees the updated
// state (finding SH-04). The caller must treat a returned error as fail-closed
// and abort the mutation.
//
// Gezählt werden nur NICHT gesperrte Admins. Ein gesperrtes Konto ist als Admin
// wertlos — Authenticate und die Sitzungsauflösung weisen es ab —, und wer es
// mitzählt, lässt zu, dass nacheinander JEDER Admin gesperrt wird: jeder Schritt
// sieht die bereits gesperrten Vorgänger als Rückfallebene und erlaubt sich
// deshalb selbst. Am Ende steht eine Installation ohne erreichbares Admin-Konto,
// und der einzige Weg zurück (PUT /api/users/{id}) liegt hinter admin().
// Aus demselben Grund zählt ein bereits gesperrter Zielbenutzer nicht als
// "letzter Admin": ihn zu löschen oder zu degradieren nimmt niemandem den Zugang.
func adminsRemaining(ctx context.Context, tx pgx.Tx, id int64, passkeyOnly bool) (count int, targetIsAdmin bool, err error) {
	rows, err := tx.Query(ctx, `SELECT id, disabled FROM users WHERE is_admin ORDER BY id FOR UPDATE`)
	if err != nil {
		return 0, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var aid int64
		var disabled bool
		if err := rows.Scan(&aid, &disabled); err != nil {
			return 0, false, err
		}
		if disabled {
			continue
		}
		count++
		if aid == id {
			targetIsAdmin = true
		}
	}
	if err := rows.Err(); err != nil {
		return 0, false, err
	}
	if passkeyOnly && targetIsAdmin && count > 1 {
		// Read credentials after acquiring the admin locks so a concurrent reset's
		// committed deletes are visible in this statement's snapshot.
		var usable int
		var targetUsable bool
		err := tx.QueryRow(ctx, `SELECT count(*), COALESCE(bool_or(u.id=$1), false)
			FROM users u WHERE u.is_admin AND NOT u.disabled AND EXISTS
			(SELECT 1 FROM webauthn_credentials c WHERE c.user_id=u.id)`, id).Scan(&usable, &targetUsable)
		if err != nil || targetUsable {
			return usable, targetUsable, err
		}
	}
	return count, targetIsAdmin, nil
}

func handleUserUpdateErr(w http.ResponseWriter, err error) {
	if isUniqueViolation(err) {
		writeError(w, http.StatusConflict, "username already exists")
		return
	}
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	writeError(w, http.StatusInternalServerError, "could not update user")
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func isForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	// PostgreSQL 18 reports ON DELETE RESTRICT as restrict_violation (23001).
	return errors.As(err, &pgErr) && (pgErr.Code == "23503" || pgErr.Code == "23001")
}
