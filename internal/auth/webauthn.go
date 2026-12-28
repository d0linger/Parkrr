package auth

import (
	"context"
	"encoding/binary"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/models"
)

// ErrWebAuthnInternal marks a backend/storage failure (credential load/save,
// user lookup) — as opposed to a failed cryptographic verification. Handlers
// must NOT count it as a brute-force attempt: transient DB errors should not
// consume a client's rate-limit budget.
var ErrWebAuthnInternal = errors.New("webauthn backend error")

// internalErr tags a backend error as ErrWebAuthnInternal while preserving the
// original for logging (errors.Is/As still see both).
func internalErr(err error) error {
	if err == nil {
		return nil
	}
	return errors.Join(ErrWebAuthnInternal, err)
}

// WebAuthnService implements passkey (WebAuthn) registration and login. It is
// nil/disabled unless a Relying Party ID is configured.
type WebAuthnService struct {
	wa             *webauthn.WebAuthn
	pool           *pgxpool.Pool
	suspendOnClone bool // finding P-06: on a clone warning, delete the credential
}

// SetSuspendOnClone toggles whether a WebAuthn clone warning (sign counter did
// not advance) deletes the offending credential, forcing re-enrollment. Default
// off: the warning is audited but the credential stays usable (finding P-06).
func (s *WebAuthnService) SetSuspendOnClone(v bool) {
	if s != nil {
		s.suspendOnClone = v
	}
}

// NewWebAuthnService builds the service. It returns (nil, nil) when rpID is
// empty, meaning passkeys are disabled.
func NewWebAuthnService(pool *pgxpool.Pool, rpID, rpName string, origins []string) (*WebAuthnService, error) {
	if rpID == "" {
		return nil, nil
	}
	wa, err := webauthn.New(&webauthn.Config{
		RPID:          rpID,
		RPDisplayName: rpName,
		RPOrigins:     origins,
	})
	if err != nil {
		return nil, err
	}
	return &WebAuthnService{wa: wa, pool: pool}, nil
}

// Enabled reports whether passkey support is active.
func (s *WebAuthnService) Enabled() bool { return s != nil && s.wa != nil }

// --- webauthn.User adapter ---

type webAuthnUser struct {
	id    int64
	name  string
	creds []webauthn.Credential
}

func userHandle(id int64) []byte {
	b := make([]byte, 8)
	// #nosec G115 -- user id is a positive bigserial; bit-preserving encoding of
	// the opaque 8-byte WebAuthn user handle.
	binary.BigEndian.PutUint64(b, uint64(id))
	return b
}

func handleToID(b []byte) int64 {
	if len(b) != 8 {
		return 0
	}
	// #nosec G115 -- exact inverse of userHandle; ids originate from int64.
	return int64(binary.BigEndian.Uint64(b))
}

func (u *webAuthnUser) WebAuthnID() []byte                         { return userHandle(u.id) }
func (u *webAuthnUser) WebAuthnName() string                       { return u.name }
func (u *webAuthnUser) WebAuthnDisplayName() string                { return u.name }
func (u *webAuthnUser) WebAuthnCredentials() []webauthn.Credential { return u.creds }
func (u *webAuthnUser) WebAuthnIcon() string                       { return "" }

// --- ceremonies ---

// BeginRegistration starts enrolling a new passkey for the authenticated user.
// A resident (discoverable) key with user verification is required so the user
// can later sign in without typing a username.
func (s *WebAuthnService) BeginRegistration(ctx context.Context, u *models.User) (*protocol.CredentialCreation, *webauthn.SessionData, error) {
	creds, err := s.loadCredentials(ctx, u.ID)
	if err != nil {
		return nil, nil, err
	}
	wu := &webAuthnUser{id: u.ID, name: u.Username, creds: creds}
	exclude := make([]protocol.CredentialDescriptor, 0, len(creds))
	for _, c := range creds {
		exclude = append(exclude, c.Descriptor())
	}
	sel := protocol.AuthenticatorSelection{
		ResidentKey:      protocol.ResidentKeyRequirementRequired,
		UserVerification: protocol.VerificationRequired,
	}
	return s.wa.BeginRegistration(wu,
		webauthn.WithAuthenticatorSelection(sel),
		webauthn.WithExclusions(exclude),
	)
}

// FinishRegistration verifies the attestation response and stores the credential.
func (s *WebAuthnService) FinishRegistration(ctx context.Context, u *models.User, sd webauthn.SessionData, r *http.Request, name string) (id int64, err error) {
	creds, err := s.loadCredentials(ctx, u.ID)
	if err != nil {
		return 0, internalErr(err)
	}
	wu := &webAuthnUser{id: u.ID, name: u.Username, creds: creds}
	// Only the library step is a verification of attacker-supplied input; the
	// surrounding load/save are backend operations.
	cred, err := s.wa.FinishRegistration(wu, sd, r)
	if err != nil {
		return 0, err
	}
	id, err = s.saveCredential(ctx, u.ID, currentToken(r), cred, name)
	if err != nil {
		return 0, internalErr(err)
	}
	if id == 0 {
		return 0, ErrRegistrationSessionGone
	}
	return id, nil
}

// ErrRegistrationSessionGone reports a verified registration whose session was
// revoked while it ran (factor reset, logout, disabled account). No credential
// was stored.
var ErrRegistrationSessionGone = errors.New("auth: session ended during passkey registration")

// BeginLogin starts a usernameless (discoverable) passkey login.
func (s *WebAuthnService) BeginLogin() (*protocol.CredentialAssertion, *webauthn.SessionData, error) {
	return s.wa.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired))
}

// errUnknownUserHandle is the lookup result for a userHandle that names no
// account. It is an ordinary verification failure, never ErrWebAuthnInternal.
var errUnknownUserHandle = errors.New("unknown passkey user handle")

// discoverableUser resolves the userHandle a client sent with a discoverable
// assertion. The handle is attacker-controlled and is looked up BEFORE any
// signature check, so a malformed handle or one naming no account returns a
// plain error: it must cost the client a throttle attempt and answer 401 exactly
// like a bad signature, not 500, which would also reveal which ids exist (audit
// AUTH-05). Only a real database failure is returned as backendErr.
func (s *WebAuthnService) discoverableUser(ctx context.Context, rawUserHandle []byte) (u webauthn.User, backendErr, err error) {
	uid := handleToID(rawUserHandle)
	if uid <= 0 {
		return nil, nil, errUnknownUserHandle
	}
	mu, err := s.userByID(ctx, uid)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, errUnknownUserHandle
	}
	if err != nil {
		return nil, err, err
	}
	creds, err := s.loadCredentials(ctx, uid)
	if err != nil {
		return nil, err, err
	}
	return &webAuthnUser{id: uid, name: mu.Username, creds: creds}, nil, nil
}

// FinishLogin verifies the assertion and returns the id of the user it belongs
// to and the credential id that signed it. The sign counter is advanced to
// detect cloned authenticators.
func (s *WebAuthnService) FinishLogin(ctx context.Context, sd webauthn.SessionData, r *http.Request) (login PasskeyLogin, err error) {
	var uid int64
	// handlerErr captures backend failures from the user-lookup callback so they
	// can be distinguished from a genuine assertion-verification failure below.
	var handlerErr error
	handler := func(_, rawUserHandle []byte) (webauthn.User, error) {
		wu, backendErr, lerr := s.discoverableUser(ctx, rawUserHandle)
		if lerr != nil {
			handlerErr = backendErr
			return nil, lerr
		}
		uid = handleToID(rawUserHandle)
		return wu, nil
	}
	cred, err := s.wa.FinishDiscoverableLogin(handler, sd, r)
	if err != nil {
		if handlerErr != nil {
			// A backend failure, not a forged assertion — don't let it count
			// against the rate limit.
			return PasskeyLogin{}, internalErr(handlerErr)
		}
		return PasskeyLogin{}, err
	}
	return s.finishVerifiedLogin(ctx, uid, cred)
}

// PasskeyLogin is a verified assertion: who signed, and with which passkey. PasskeyID is its
// row, set only with a clone warning, for the entry in the audit log.
type PasskeyLogin struct {
	UserID, PasskeyID int64
	Username          string
	CredentialID      []byte
	CloneWarning      bool
}

// ErrPasskeySuspended reports a credential rejected by the configured clone policy.
var ErrPasskeySuspended = errors.New("auth: passkey suspended after clone warning")

// finishVerifiedLogin applies credential policy only after cryptographic verification.
func (s *WebAuthnService) finishVerifiedLogin(
	ctx context.Context, uid int64, cred *webauthn.Credential,
) (PasskeyLogin, error) {
	// go-webauthn sets CloneWarning when the presented sign counter did not advance
	// past the stored value — a strong signal the authenticator was cloned. The
	// assertion itself verified, but suspension must reject this login as well as
	// remove the credential. The caller writes the security audit event.
	login := PasskeyLogin{UserID: uid, CredentialID: cred.ID, CloneWarning: cred.Authenticator.CloneWarning}
	if login.CloneWarning {
		// Read before the credential goes. The entry matters more than its details.
		if err := s.pool.QueryRow(ctx, `SELECT c.id, u.username FROM webauthn_credentials c JOIN users u ON u.id = c.user_id
			 WHERE c.credential_id=$1`, cred.ID).Scan(&login.PasskeyID, &login.Username); err != nil {
			slog.Warn("could not name the passkey of a clone warning", "user_id", uid, "err", err)
		}
		slog.Warn("passkey clone warning: authenticator sign counter did not advance", "user_id", uid)
		if s.suspendOnClone {
			if _, derr := s.pool.Exec(ctx,
				`DELETE FROM webauthn_credentials WHERE credential_id=$1`, cred.ID); derr != nil {
				// Fail closed: the operator asked to suspend a cloned credential, so
				// if we cannot, deny this login rather than leave the credential usable.
				slog.Error("failed to suspend cloned passkey credential", "user_id", uid, "err", derr)
				return PasskeyLogin{CloneWarning: true}, internalErr(derr)
			}
			slog.Warn("suspended passkey credential after clone warning; re-enrollment required", "user_id", uid)
			// The credential is gone; skip the counter write.
			return login, ErrPasskeySuspended
		}
	}
	// The login already succeeded; a failed counter write must not fail it, but
	// log it since a stale counter degrades cloned-authenticator detection.
	if err := s.updateSignCount(ctx, cred.ID, cred.Authenticator.SignCount); err != nil {
		slog.Warn("failed to update passkey sign count", "user_id", uid, "err", err)
	}
	return login, nil
}

// --- credential store ---

// CredentialInfo is the UI-facing view of a stored passkey.
type CredentialInfo struct {
	ID         int64      `json:"id"`
	Name       string     `json:"name"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

func (s *WebAuthnService) loadCredentials(ctx context.Context, userID int64) ([]webauthn.Credential, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT credential_id, public_key, attestation_type, aaguid, sign_count,
		        transports, backup_eligible, backup_state
		 FROM webauthn_credentials WHERE user_id=$1`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []webauthn.Credential
	for rows.Next() {
		var (
			c          webauthn.Credential
			transports string
			signCount  int64
			beligible  bool
			bstate     bool
		)
		if err := rows.Scan(&c.ID, &c.PublicKey, &c.AttestationType, &c.Authenticator.AAGUID,
			&signCount, &transports, &beligible, &bstate); err != nil {
			return nil, err
		}
		c.Authenticator.SignCount = uint32(signCount) // #nosec G115 -- counter fits uint32 per spec
		c.Flags.BackupEligible = beligible
		c.Flags.BackupState = bstate
		for _, tr := range strings.Split(transports, ",") {
			if tr = strings.TrimSpace(tr); tr != "" {
				c.Transport = append(c.Transport, protocol.AuthenticatorTransport(tr))
			}
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// saveCredential stores a verified credential only while the registering session
// still exists. The session was checked once at the start of the request; an
// administrator's factor reset deletes credentials and sessions after locking the
// user row. Locking that row here (FOR SHARE) orders the two: a reset that
// committed first has removed the session and nothing is stored (false); a later
// reset waits for this insert and then deletes the new credential with the rest.
func (s *WebAuthnService) saveCredential(ctx context.Context, userID int64, sessionToken string, c *webauthn.Credential, name string) (id int64, err error) {
	transports := make([]string, 0, len(c.Transport))
	for _, tr := range c.Transport {
		transports = append(transports, string(tr))
	}
	if strings.TrimSpace(name) == "" {
		name = "Passkey"
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var disabled bool
		err := tx.QueryRow(ctx, `SELECT disabled FROM users WHERE id = $1 FOR SHARE`, userID).Scan(&disabled)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && disabled) {
			return nil
		}
		if err != nil {
			return err
		}
		// A statement of its own: only a snapshot taken AFTER the lock sees the
		// reset's session deletion (a subquery of the locking SELECT would not).
		// FOR SHARE on the session orders logout and session revocation (which
		// delete only this row) the same way.
		var expires time.Time
		err = tx.QueryRow(ctx,
			`SELECT expires_at FROM sessions WHERE token = $1 AND user_id = $2 FOR SHARE`,
			sessionToken, userID).Scan(&expires)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		// Expiry in yet another statement: its statement_timestamp() is taken after
		// the session lock was granted. now(), or the timestamp of the locking
		// statement itself, would still be the time before the wait.
		var live bool
		if err := tx.QueryRow(ctx, `SELECT $1::timestamptz > statement_timestamp()`, expires).Scan(&live); err != nil || !live {
			return err
		}
		return tx.QueryRow(ctx,
			`INSERT INTO webauthn_credentials
			   (user_id, credential_id, public_key, attestation_type, aaguid, sign_count,
			    transports, backup_eligible, backup_state, name)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
			userID, c.ID, c.PublicKey, c.AttestationType, c.Authenticator.AAGUID,
			int64(c.Authenticator.SignCount), strings.Join(transports, ","),
			c.Flags.BackupEligible, c.Flags.BackupState, strings.TrimSpace(name)).Scan(&id)
	})
	if err != nil {
		return 0, err
	}
	return id, nil
}

func (s *WebAuthnService) updateSignCount(ctx context.Context, credID []byte, count uint32) error {
	_, err := s.pool.Exec(ctx,
		// GREATEST prevents a stale/out-of-order concurrent assertion from regressing the
		// stored counter, which would weaken authenticator-clone detection (finding M-04).
		`UPDATE webauthn_credentials SET sign_count=GREATEST(sign_count,$1), last_used_at=now() WHERE credential_id=$2`,
		int64(count), credID)
	return err
}

func (s *WebAuthnService) userByID(ctx context.Context, id int64) (*models.User, error) {
	var u models.User
	err := s.pool.QueryRow(ctx,
		`SELECT id, username FROM users WHERE id=$1`, id).Scan(&u.ID, &u.Username)
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// ListCredentials returns passkey metadata for display.
func (s *WebAuthnService) ListCredentials(ctx context.Context, userID int64) ([]CredentialInfo, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, name, created_at, last_used_at
		 FROM webauthn_credentials WHERE user_id=$1 ORDER BY created_at`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CredentialInfo{}
	for rows.Next() {
		var ci CredentialInfo
		if err := rows.Scan(&ci.ID, &ci.Name, &ci.CreatedAt, &ci.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, ci)
	}
	return out, rows.Err()
}

// DeleteCredentialSafely optionally preserves at least one credential. The user
// row lock serializes concurrent deletions, so passkey-only mode cannot be
// bypassed by deleting the last two credentials in parallel.
func (s *WebAuthnService) DeleteCredentialSafely(ctx context.Context, userID, id int64, keepOne bool) (deleted int64, lastCredential bool, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var lockedID int64
	if err := tx.QueryRow(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userID).Scan(&lockedID); err != nil {
		return 0, false, err
	}
	if keepOne {
		var count int
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM webauthn_credentials WHERE user_id=$1`, userID).Scan(&count); err != nil {
			return 0, false, err
		}
		if count <= 1 {
			var owns bool
			if err := tx.QueryRow(ctx,
				`SELECT EXISTS(SELECT 1 FROM webauthn_credentials WHERE id=$1 AND user_id=$2)`, id, userID).Scan(&owns); err != nil {
				return 0, false, err
			}
			if owns {
				return 0, true, nil
			}
		}
	}
	ct, err := tx.Exec(ctx,
		`DELETE FROM webauthn_credentials WHERE id=$1 AND user_id=$2`, id, userID)
	if err != nil {
		return 0, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, false, err
	}
	return ct.RowsAffected(), false, nil
}
