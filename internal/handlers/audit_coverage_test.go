package handlers

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// Audit-coverage guard.
//
// The audit trail is only worth something if it stays complete as handlers are
// added and edited. These tests parse the handler sources and fail the build when
// a mutation would silently stop being provable:
//
//  1. no DELETE may audit with a bare summary — the row is gone afterwards, so an
//     id-only entry can never be resolved back to the object (use auditDeleted);
//  2. an audit call that carries field changes must cover every column its UPDATE
//     writes — a partial diff hides real edits (this is how the vehicle rename and
//     the billing-settings gaps were found).
//
// Both are deliberately source-level checks: there is no runtime hook that could
// notice a forgotten field, and a reviewer cannot hold 95 call sites in their head.

// Any audit spelling other than auditDeleted, recording action "delete". The
// argument prefix before `r` varies (ctx/tx, r.Context()/tx, none), and the earlier
// version of this pattern pinned it too tightly: it matched only `h.audit(r,` and
// `h.audit…(ctx, tx, r,`, so a live `h.auditChange(r, "delete", …)`
// slipped straight past the guard that exists to catch it.
// Matching on the helper name plus the "delete" literal keeps it spelling-agnostic.
var reBareDelete = regexp.MustCompile(`h\.(?:audit|auditTx|auditAs|auditChange|auditChangeTx|auditInsert)\([^)]*?"delete"`)

// TestAuditDeletesCarryASnapshot fails if any deletion is recorded with a plain
// summary instead of auditDeleted, which preserves the removed row's values.
func TestAuditDeletesCarryASnapshot(t *testing.T) {
	var bad []string
	for _, hf := range handlerFuncs(t) {
		// auditDeleted is the sanctioned wrapper; its own body naturally contains the
		// delete-audit call this test forbids everywhere else.
		if hf.Name == "auditDeleted" || hf.Name == "auditDeletedTx" {
			continue
		}
		if reBareDelete.MatchString(hf.Body) {
			bad = append(bad, hf.File+" "+hf.Name)
		}
	}
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Fatalf("deletion(s) audited without a snapshot of the removed row — use h.auditDeleted so the entry\n"+
			"stays resolvable after the row is gone:\n  %s", strings.Join(bad, "\n  "))
	}
}

// handlerFunc is one method on *Handler with the exact source of its body. The
// boundaries come from go/ast, not from a regex: a regex over `func … { … }`
// silently mis-slices real functions — it dropped UpdateVehicle entirely, and a
// guard that skips the very handler it is meant to watch is worse than no guard.
type handlerFunc struct {
	File string
	Name string
	Body string
	// Reach ist Body PLUS die Rümpfe aller Hilfsfunktionen desselben Pakets, die
	// von hier aus (auch mittelbar) aufgerufen werden.
	//
	// Ohne das entkommt jede Anweisung dem Wächter, sobald sie in eine Hilfsfunktion
	// wandert: anonymizeUnlinkedTraces trägt die UPDATEs auf spot_occupancy_history
	// und mail_log, die früher in AnonymizePerson standen — der Wächter sah dort
	// keine UPDATE-Anweisung mehr und lief LEER durch, statt zu prüfen. Eine
	// Auslagerung darf kein Weg an der Prüfung vorbei sein.
	Reach string
	// Keep function boundaries so an unrelated helper map cannot be mistaken for
	// part of another function's audit payload.
	ReachBodies []string
}

func handlerFuncs(t *testing.T) []handlerFunc {
	t.Helper()
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("glob: %v", err)
	}
	var out []handlerFunc
	fset := token.NewFileSet()
	for _, p := range paths {
		if strings.HasSuffix(p, "_test.go") {
			continue
		}
		src, rerr := os.ReadFile(p)
		if rerr != nil {
			t.Fatalf("read %s: %v", p, rerr)
		}
		f, perr := parser.ParseFile(fset, p, src, 0)
		if perr != nil {
			t.Fatalf("parse %s: %v", p, perr)
		}
		for _, d := range f.Decls {
			fn, ok := d.(*ast.FuncDecl)
			// Package-level funcs count too, not just methods on *Handler: the *Tx helpers
			// (createVehiclesTx, settleItemTx, recordPeriodPaymentTx …) carry real UPDATEs
			// and DELETEs, and skipping them left those paths outside both guards.
			if !ok || fn.Body == nil {
				continue
			}
			s := fset.Position(fn.Body.Pos()).Offset
			e := fset.Position(fn.Body.End()).Offset
			out = append(out, handlerFunc{File: p, Name: fn.Name.Name, Body: string(src[s:e])})
		}
	}
	if len(out) == 0 {
		t.Fatal("no handler functions found")
	}
	bodies := make(map[string]string, len(out))
	for _, hf := range out {
		// Gleichnamige Funktionen GIBT es in diesem Paket (parse, Error, Send, Enabled
		// auf verschiedenen Empfängern). Ein blosses Überschreiben verlöre alle Rümpfe
		// bis auf den zuletzt gelesenen — die Prüfung würde also stillschweigend ENGER,
		// nicht weiter. Deshalb anhängen: Reach kann dadurch höchstens zu weit greifen
		// (ein fremder gleichnamiger Rumpf wird mitgeprüft), nie zu eng.
		bodies[hf.Name] += hf.Body + "\n"
	}
	for i := range out {
		out[i].ReachBodies = reachableBodies(out[i].Name, bodies)
		out[i].Reach = strings.Join(out[i].ReachBodies, "\n")
	}
	return out
}

// reachableBodies sammelt den Rumpf von name und die Rümpfe aller Paketfunktionen, die von
// dort aus erreichbar sind. Die Tiefe ist unbegrenzt, aber jeder Name wird nur einmal
// aufgenommen — Rekursion und Zyklen laufen damit nicht ins Leere.
func reachableBodies(name string, bodies map[string]string) []string {
	var out []string
	seen := map[string]bool{}
	var walk func(string)
	walk = func(n string) {
		if seen[n] {
			return
		}
		seen[n] = true
		body, ok := bodies[n]
		if !ok {
			return
		}
		out = append(out, body)
		for _, m := range reCallName.FindAllStringSubmatch(body, -1) {
			walk(m[1])
		}
	}
	walk(name)
	return out
}

var (
	reUpdateSet = regexp.MustCompile(`(?s)UPDATE \w+ SET (.*?)(?:WHERE|RETURNING)`)
	// Aufrufe im Rumpf: `name(` UND `x.name(`. Der Selektor-Vorsatz ist optional und
	// wird verworfen — sonst blieb die haeufigste Form draussen: eine Hilfsfunktion,
	// die als Methode auf *Handler gerufen wird (h.settleItemTx(...)), fiel aus Reach
	// heraus und damit wieder aus der Pruefung — genau der Fluchtweg, den Reach schliesst.
	reCallName  = regexp.MustCompile(`(?:^|[^\w])(?:\w+\.)?(\w+)\(`)
	reQuotedKey = regexp.MustCompile(`"([a-z_]+)":`)
	// A struct-based diff: diffFields(old|prev|existing, …) — or one built from a
	// local audit-view struct literal, e.g. diffFields(hallAudit{…}, hallAudit{…}).
	reStructDif = regexp.MustCompile(`diffFields\(\s*(?:old|prev|existing)\b|diffFields\(\s*\n?\s*\w+\{`)
	// Column names may contain digits (s3_cron, s3_keep) but never start with one. The
	// old ^[a-z_]+$ silently SKIPPED such columns, so a diff could omit them and pass.
	reColumn = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
)

// auditIgnoredColumns are columns a diff may legitimately omit.
//
//   - bookkeeping/side-effect counters that no user edits directly,
//   - settlement state that is not an edit of the record,
//   - who/when, which the audit row itself already carries,
//   - and secrets/binary payloads that must never be read into the trail.
var auditIgnoredColumns = map[string]bool{
	"updated_at": true, "created_at": true,
	"next_invoice_no": true, "paid_amount": true,
	"paid_periods": true, "paid_fixed": true, "rates_synced": true,
	"reversed_at": true, "reversed_by": true,
	"password_hash": true, "totp_secret": true,
	"data": true, "byte_size": true, "content_type": true,
	"spot_id":  true, // recorded as vehicle_id / vehicle_ids by the spot handlers
	"geometry": true, // recorded as a size state, never the blob
}

// auditIgnoredPerFunc narrows an exemption to the ONE function where it is
// justified. A column listed in auditIgnoredColumns is exempt everywhere, which is
// wrong for a column that is a side effect in one handler and the user's actual
// change in another — a blanket entry would silently license omitting it for good.
var auditIgnoredPerFunc = map[string]map[string]bool{
	// UpdateWaitlist: Kontaktdaten eines Interessenten (noch keine Person). Die
	// Warteliste löscht sich nach 12 Monaten, weil die Einwilligung nur dafür gilt;
	// Vorher/Nachher-Werte im Änderungsprotokoll würden diese Frist unterlaufen. Der
	// Eintrag vermerkt deshalb nur „Kontaktdaten geändert“, die Sachfelder stehen im Diff.
	"UpdateWaitlist": {"name": true, "email": true, "phone": true, "note": true},
	// ConfirmOutbox clears the error text of the mail queue. It can quote the address, which
	// an anonymization could not remove from the audit log again.
	// The attachment is a copy of the stored invoice and goes after every delivery.
	// The recipient is emptied when it is unknown; the entry says so, the log keeps no address.
	// sent_to: likewise, in the reminder history.
	"ConfirmOutbox": {"recipient": true, "sent_to": true, "last_error": true, "attachment": true},
	// RemindInvoice notes the mail in the queue while it is on its way (finishOutbox). That
	// state is not a change of the invoice; the audit entry names the reminder itself.
	"RemindInvoice": {"recipient": true, "body": true, "status": true, "last_error": true, "attachment": true, "sent_at": true, "needs_review": true},
	// DeletePayment reverses a payment and clears `paid` on the vehicles/charges that
	// payment had stamped. That is the mechanical cascade of un-booking it, not an edit
	// of those records — the payment's own entry is the trail. Everywhere else `paid` is
	// the user's change (the agreement flag) and must stay audited, which is why this
	// is scoped to the handler instead of living in auditIgnoredColumns.
	"DeletePayment": {"paid": true, "paid_through": true},
	// Der Layout-Entwurf ist die Arbeitskopie des Editors: er speichert sich alle paar
	// Sekunden selbst und ändert nichts, was außer dem Bearbeiter jemand sieht. Beginn,
	// Übernahme durch einen anderen Benutzer und Verwerfen stehen als Ereignis im
	// Protokoll; der gültige Grundriss wird erst durch ApplyHallDraft ersetzt, und das
	// ist dort mit Vorher/Nachher belegt.
	"SaveHallDraft":    {"draft_geometry": true, "draft_by": true, "draft_by_name": true, "draft_at": true, "draft_base_rev": true},
	"DiscardHallDraft": {"draft_geometry": true, "draft_by": true, "draft_by_name": true, "draft_at": true, "draft_base_rev": true},
	// ApplyCredit ist dieselbe Sache in die andere Richtung: das Verrechnen eines
	// vorhandenen Guthabens stempelt über settleItemTx `paid=true` auf die gedeckten
	// Gefährte und Zusatzkosten. Auch das ist der mechanische Nachvollzug einer
	// Zahlungszuordnung, nicht die Bearbeitung dieser Datensätze — die Zeile der
	// Zahlung ist der Nachweis, und der Handler protokolliert zusätzlich, WAS er
	// gedeckt hat.
	//
	// Sichtbar wurde das erst, als der Wächter den Hilfsfunktionen zu folgen begann
	// (siehe handlerFunc.Reach): settleItemTx trägt selbst keinen auditChange und
	// wurde darum bis dahin gar nicht geprüft. Die Lücke war also immer da.
	// paid_through (vehicles) ist die Grenze derselben Zuordnung — der Tag, bis zu
	// dem der zugeordnete Betrag die Miete bezahlt; es folgt mechanisch aus `paid`.
	"ApplyCredit": {"paid": true, "paid_through": true, "archived": true},
	// archived (vehicles) ist ueberall dort ein mechanischer Nachvollzug, wo ein
	// Gefaehrt durch Bezahlen/Abschliessen zu liegt: autoArchiveIfClosed (vehicles.go)
	// und ArchiveSettledExpiredVehicles (agreements.go) setzen es, nicht der Bediener.
	// Der Eintrag des ausloesenden Vorgangs IST die Spur.
	//
	// Bewusst je Handler und NICHT in auditIgnoredColumns: fuer Kategorien und
	// Leistungen ist archived die eigene Entscheidung des Bedieners, mit eigenem
	// Endpunkt (SetCategoryArchived, SetServiceArchived) — dort muss es protokolliert
	// bleiben. Genau der Fall, vor dem der Kommentar oben warnt.
	//
	// Sichtbar wurde die Gruppe erst, als reCallName auch Methodenaufrufe (h.name(...))
	// erfasste; vorher fiel jeder ueber *Handler gerufene Helfer aus der Pruefung.
	"SetAgreementPaid":       {"archived": true},
	"SetAgreementPeriodPaid": {"archived": true},
	"ChangeVehicleStatus":    {"archived": true},
	// Reversal belongs to the separate payment audit from reverseTogglePaymentTx;
	// the operational vehicle/charge diff does not claim to be a payment diff.
	"MarkPaid":      {"archived": true, "reversed": true},
	"SetChargePaid": {"reversed": true},
	"UpdateVehicle": {"archived": true},
	// CreatePayment deckt ueber settleItemTx Posten ab und stempelt dabei paid; dazu
	// archiviert es geschlossene Gefaehrte. Dieselbe Begruendung wie DeletePayment.
	"CreatePayment": {"paid": true, "paid_through": true, "archived": true},
	// ResolvePortalRequest stempelt beim Erledigen resolved_at/resolved_by — das
	// "wer/wann", das die Audit-Zeile selbst trägt (Nutzer + Zeitpunkt stehen in
	// ihr), plus der status, den der Eintrag als Text nennt. Kein eigener Diff
	// nötig; die inhaltliche Übernahme (Kontaktdaten) diffst der Handler separat
	// mit Vorher/Nachher auf der PERSON.
	"ResolvePortalRequest": {"resolved_at": true, "resolved_by": true},
	// The 2FA handlers DO record this column — as `two_factor_active`, because
	// isSecretField substring-matches "totp" and would rewrite a `totp_enabled` key to
	// ***REDACTED***, turning a harmless boolean into a payload that carries nothing
	// and falsely signals a leaked credential. The exemption covers the alias, not a
	// gap (TestTwoFactorAuditShowsTheChange); everywhere else it must appear in the diff.
	"TOTPSetup": {"totp_enabled": true},
	// Pending enrollment material is intentionally never copied into the trail.
	// The setup/enable audit events record the ceremony outcome; the nonce, encrypted
	// secret, and expiry are short-lived authentication internals. Failure counters,
	// lockouts, and the replay step are discarded with the factor, not user edits.
	"TOTPDisable": {
		"totp_enabled":        true,
		"pending_totp_secret": true, "pending_totp_nonce": true, "pending_totp_expires_at": true,
		"totp_failures": true, "totp_locked_until": true, "last_totp_step": true,
	},
	// The admin 2FA reset discards a half-finished enrollment (audit AUTH-04) and
	// clears the second-factor failure counter and lock (AUTH-03). Both are
	// authentication internals cleared as a consequence of the reset, whose own
	// entry (two_factor_active diff plus passkey count) is the trail.
	"ResetUserTOTP": {
		"totp_enabled":        true,
		"pending_totp_secret": true, "pending_totp_nonce": true, "pending_totp_expires_at": true,
		"totp_failures": true, "totp_locked_until": true, "last_totp_step": true,
	},
	// AnonymizePerson revokes the person's self-service portal tokens as a mechanical
	// side-effect of anonymizing them — a live magic link must not survive the erasure.
	// That is the consequence of the anonymize action, whose own audit entry is the
	// trail, not a user edit of the token rows. Scoped here; RevokePortalLink still
	// audits `revoked` directly (finding H-05).
	//
	// payload (portal_requests) und recipients (mail_log) gehören zur selben Klasse:
	// die Löschung greift bis in jede Nebentabelle mit Personenbezug durch, und der
	// Sinn der Sache ist, dass die alten Werte VERSCHWINDEN. Ein Vorher/Nachher-Diff
	// würde genau die gelöschten Daten ins Änderungsprotokoll schreiben und die
	// Löschung damit aufheben — dieselbe Begründung, aus der der Anonymisierungs-
	// Eintrag schon bisher keine Personendaten trägt (siehe Test
	// TestAuditEintragEnthaeltDieGeloeschtenDatenNicht).
	// sent_to (invoice_reminders) gehoert in dieselbe Klasse wie recipients und payload:
	// die Loeschung greift bis in jede Nebentabelle mit Personenbezug durch, und der Sinn
	// der Sache ist, dass die alten Werte VERSCHWINDEN. Ein Vorher/Nachher-Diff schriebe
	// die geloeschte Adresse ins Aenderungsprotokoll und hoebe die Loeschung damit auf.
	// error (mail_log) ebenso: der SMTP-Fehlertext zitiert die abgewiesene Adresse
	// (PRT-03), geschwärzt wird genau sie.
	// note (access_media_loans, Ausbau 34): die Freitext-Notiz zur Ausgabe eines
	// Schlüssels kann Personenbezug tragen und gehört in dieselbe Klasse.
	// Mail subjects and the link identifying their customer are erased together.
	// Copying either old value into the audit record would preserve the association.
	// label, license_plate and notes (vehicles, archived only): an archived vehicle
	// keeps its id for the retained bookings, but its identifiers go with the
	// erasure. A diff would copy the plate into the append-only log (audit
	// 2026-12-11, finding on erasure scope).
	"AnonymizePerson": {"revoked": true, "payload": true, "recipients": true, "sent_to": true, "error": true, "last_error": true, "note": true, "subject": true, "person_id": true,
		"label": true, "license_plate": true, "notes": true},
}

// TestAuditDiffsCoverEveryWrittenColumn fails when a handler records field changes
// but leaves out a column its own UPDATE writes.
func TestAuditDiffsCoverEveryWrittenColumn(t *testing.T) {
	var bad []string
	for _, hf := range handlerFuncs(t) {
		if missing := missingAuditColumns(hf); len(missing) > 0 {
			bad = append(bad, hf.File+" "+hf.Name+": "+strings.Join(missing, ", "))
		}
	}
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Fatalf("audit diff(s) omit columns the UPDATE writes — a change to these fields would not be\n"+
			"provable. Add them to the diff, or to auditIgnoredColumns with a reason:\n  %s",
			strings.Join(bad, "\n  "))
	}
}

func missingAuditColumns(hf handlerFunc) []string {
	if !strings.Contains(hf.Body, "auditChange") {
		return nil // no field-level audit here; other tests cover presence
	}
	// A struct diff covers its JSON-tagged fields by construction. Search the
	// whole local body because the diff can be prepared before the audit call.
	if reStructDif.MatchString(hf.Body) {
		return nil
	}
	audited := map[string]bool{}
	for _, body := range hf.ReachBodies {
		idx := strings.Index(body, "auditChange")
		if idx < 0 {
			continue
		}
		// Helpers can audit their own updates transactionally. Only their audit
		// segment contributes keys; unrelated maps elsewhere do not prove a diff.
		for _, k := range reQuotedKey.FindAllStringSubmatch(body[idx:], -1) {
			audited[k[1]] = true
		}
	}
	var missing []string
	seenCol := map[string]bool{}
	// Check every reachable UPDATE, not just the first or the handler's own SQL.
	for _, set := range reUpdateSet.FindAllStringSubmatch(hf.Reach, -1) {
		for _, part := range strings.Split(strings.ReplaceAll(set[1], "\n", " "), ",") {
			col := strings.TrimSpace(strings.SplitN(part, "=", 2)[0])
			if !reColumn.MatchString(col) || auditIgnoredColumns[col] || auditIgnoredPerFunc[hf.Name][col] || audited[col] || seenCol[col] {
				continue
			}
			seenCol[col] = true
			missing = append(missing, col)
		}
	}
	sort.Strings(missing)
	return missing
}

func TestAuditDiffsIncludeReachableHelperAudits(t *testing.T) {
	const caller = `{
		h.reopen();
		tx.Exec(ctx, "UPDATE payments SET reversed=true WHERE id=$1", id);
		h.auditChangeTx(ctx, tx, r, "update", "payment", id, "reversed", map[string]any{"reversed": true});
	}`
	const helper = `{
		tx.Exec(ctx, "UPDATE bank_transactions SET status='offen', person_id=NULL WHERE id=$1", id);
		h.auditChangeTx(ctx, tx, r, "update", "bank_transaction", id, "reopened", map[string]any{"status": "offen", "person_id": nil});
	}`
	for _, tc := range []struct {
		name   string
		caller string
		helper string
		extra  map[string]string
		want   string
	}{
		{name: "helper audits its own update", caller: caller, helper: helper},
		{name: "nested helper audit", caller: strings.ReplaceAll(caller, "h.reopen()", "h.bridge()"), helper: helper,
			extra: map[string]string{"bridge": `{ h.reopen() }`}},
		{name: "missing helper column remains rejected", caller: caller,
			helper: strings.ReplaceAll(helper, `, "person_id": nil`, ""), want: "person_id"},
		{name: "unrelated helper map proves no audit", caller: caller,
			helper: `{ tx.Exec(ctx, "UPDATE bank_transactions SET person_id=NULL WHERE id=$1", id); return map[string]any{"person_id": nil} }`,
			want:   "person_id"},
		{name: "unreachable audit cannot cover missing diff", caller: caller,
			helper: strings.ReplaceAll(helper, `, "person_id": nil`, ""), extra: map[string]string{"unrelated": helper}, want: "person_id"},
		{name: "missing caller column remains rejected", caller: strings.ReplaceAll(caller, "reversed=true WHERE", "reversed=true, note='' WHERE"),
			helper: helper, want: "note"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bodies := map[string]string{"caller": tc.caller, "reopen": tc.helper}
			for name, body := range tc.extra {
				bodies[name] = body
			}
			reach := reachableBodies("caller", bodies)
			hf := handlerFunc{Name: "caller", Body: tc.caller, Reach: strings.Join(reach, "\n"), ReachBodies: reach}
			if got := strings.Join(missingAuditColumns(hf), ", "); got != tc.want {
				t.Errorf("missing audit columns = %q, want %q", got, tc.want)
			}
			// Each helper is also checked independently: a caller's audit must not
			// conceal a field the helper itself writes without recording it.
			if tc.name == "missing helper column remains rejected" {
				reach := reachableBodies("reopen", bodies)
				hf := handlerFunc{Name: "reopen", Body: tc.helper, Reach: strings.Join(reach, "\n"), ReachBodies: reach}
				if got := strings.Join(missingAuditColumns(hf), ", "); got != "person_id" {
					t.Errorf("independent helper check = %q, want person_id", got)
				}
			}
		})
	}
}

// reSecretWord matches a credential-ish word. It is applied to two different
// things below (an interpolated expression, and a string literal), which is why it
// must not be run over raw source text: `u.Username+" regenerated recovery codes"`
// contains the word "recovery" in PROSE, and flagging that is a false positive.
// The AST walk separates the literal parts from the interpolated ones first.
var reSecretWord = regexp.MustCompile(`(?i)(password|passwort|secret|token|apikey|api_key|privatekey|private_key|accesskey|access_key|credential|hash|salt|totp|backup_?code|recovery)`)

// auditCallNames is every spelling that writes an audit row — including the
// package-level auditSystem in cmd/parkrr, which audits the boot-time bootstrap
// without a request.
var auditCallNames = map[string]bool{
	"audit": true, "auditTx": true, "auditAs": true, "auditInsert": true,
	"auditChange": true, "auditChangeTx": true,
	"auditCreated": true, "auditCreatedTx": true,
	"auditDeleted": true, "auditDeletedTx": true, "auditSystem": true,
}

// auditSummaryDirs are the trees this guard walks. cmd/parkrr is included on
// purpose: audit_redact.go names its bootstrap as the worked example of the
// convention, so the guard has to actually reach it.
var auditSummaryDirs = []string{".", filepath.Join("..", "..", "cmd", "parkrr")}

// TestAuditSummariesCarryNoSecretIdentifiers guards the one part of an audit row
// that the redaction choke point cannot reach.
//
// redactChanges filters the `changes` column by field NAME, but `summary` is free
// text concatenated at the call site — there is no field name to key a policy on.
// A handler writing `h.audit(r, "update", "user", id, "reset token to "+tok)` would
// put a credential in clear text into an append-only, seven-year table and no
// redaction test would notice. Two shapes are therefore rejected:
//
//  1. an INTERPOLATED expression whose text reads like a credential
//     (`+newPassword`, `+cfg.APIKey`) — the value itself is going into the row;
//  2. a string literal that ANNOUNCES a credential and has something concatenated
//     AFTER it (`"neues Passwort: "+x`) — the label promises the value follows,
//     whatever the variable happens to be called.
//
// A literal that merely mentions a credential in prose and ENDS the expression
// ("… regenerated recovery codes") is fine: it names the operation, not a value.
// That distinction is the whole reason this runs on the AST and not on source text.
func TestAuditSummariesCarryNoSecretIdentifiers(t *testing.T) {
	var bad []string
	for _, dir := range auditSummaryDirs {
		paths, err := filepath.Glob(filepath.Join(dir, "*.go"))
		if err != nil {
			t.Fatalf("glob %s: %v", dir, err)
		}
		for _, p := range paths {
			if strings.HasSuffix(p, "_test.go") {
				continue
			}
			src, rerr := os.ReadFile(p)
			if rerr != nil {
				t.Fatalf("read %s: %v", p, rerr)
			}
			fset := token.NewFileSet()
			f, perr := parser.ParseFile(fset, p, src, 0)
			if perr != nil {
				t.Fatalf("parse %s: %v", p, perr)
			}
			ast.Inspect(f, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || !isAuditCall(call.Fun) {
					return true
				}
				for _, arg := range call.Args {
					// Only a summary is built with `+`; ids, actions and changes never are.
					be, isAdd := arg.(*ast.BinaryExpr)
					if !isAdd || be.Op != token.ADD {
						continue
					}
					parts := flattenAdd(be)
					for i, part := range parts {
						txt := exprText(fset, src, part)
						where := p + ":" + strconv.Itoa(fset.Position(part.Pos()).Line)
						if lit, isLit := part.(*ast.BasicLit); isLit && lit.Kind == token.STRING {
							if i < len(parts)-1 && reSecretWord.MatchString(txt) {
								bad = append(bad, where+": label "+txt+" precedes a concatenated value")
							}
							continue
						}
						if reSecretWord.MatchString(txt) {
							bad = append(bad, where+": interpolates "+txt)
						}
					}
				}
				return true
			})
		}
	}
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Fatalf("audit summary carries a credential — summaries are NOT redacted (only `changes` is,\n"+
			"see audit_redact.go). Log the object and the operation, never the value:\n  %s",
			strings.Join(bad, "\n  "))
	}
}

// isAuditCall reports whether a call expression is one of the audit writers,
// whether spelled as a method (h.audit) or a plain function (auditSystem).
func isAuditCall(fun ast.Expr) bool {
	switch t := fun.(type) {
	case *ast.SelectorExpr:
		return auditCallNames[t.Sel.Name]
	case *ast.Ident:
		return auditCallNames[t.Name]
	}
	return false
}

// flattenAdd turns a left-leaning `a + b + c` tree into its operands.
func flattenAdd(e ast.Expr) []ast.Expr {
	be, ok := e.(*ast.BinaryExpr)
	if !ok || be.Op != token.ADD {
		return []ast.Expr{e}
	}
	return append(flattenAdd(be.X), flattenAdd(be.Y)...)
}

// exprText returns the exact source of an expression.
func exprText(fset *token.FileSet, src []byte, e ast.Expr) string {
	return string(src[fset.Position(e.Pos()).Offset:fset.Position(e.End()).Offset])
}

// auditExemptHandlers are the mutating routes that legitimately write no audit row.
// Each entry needs a reason that survives review: "it seemed noisy" is not one. The
// list is deliberately tiny and deliberately explicit — everything NOT in it must
// audit, which is what makes the rule enforceable rather than aspirational.
var auditExemptHandlers = map[string]string{
	"PasskeyRegisterBegin": "WebAuthn ceremony start; stores only an ephemeral challenge, the finish step is audited",
	"PasskeyLoginBegin":    "WebAuthn ceremony start; stores only an ephemeral challenge, the finish step is audited",
	"BackupValidate":       "read-only (decrypt + pg_restore --list), changes nothing",
	"BackupValidateS3":     "read-only S3 download plus decrypt and pg_restore --list, changes nothing",
	"BackupS3Test":         "read-only connection test, changes nothing",
	"TaxReviewPreview":     "stateless calculation of supplied values; nil-receiver tests prove no database access or persisted state, so an audit write would violate the read-only contract",
	"TaxImportPreview":     "stateless validation of external entries; nil-receiver and replay tests prove no database access or persisted import state",
	"ClientError":          "forwards a browser error to slog, touches no domain data",
	"VehicleDeleteCheck":   "preview of a deletion: runs the guards and the DELETE in a transaction that is always rolled back; delete_check_test.go proves the row stays and no audit entry appears. POST only so that the lock-taking work sits behind the CSRF check",
	"SettleSpotBatch":      "touches no spot and no vehicle: tells what an earlier batch wrote (audited by that batch), or notes that a request which never arrived is refused; spot_batch_result_test.go proves nothing else is written",
	"ReorderPhotos":        "reine Darstellungsreihenfolge derselben Fotos — kein Inhalt entsteht, ändert sich oder verschwindet; Upload und Löschen der Fotos selbst sind auditiert",
}

// TestEveryMutatingRouteIsAudited walks the route table and fails when a
// POST/PUT/PATCH/DELETE handler contains no audit call.
//
// The per-handler guards elsewhere in this file check the QUALITY of an entry; this
// one checks that an entry exists at all. It is what catches a newly added endpoint
// that simply forgot — the gap that let session revocation and TOTP setup ship
// unlogged. Reachable helper bodies also count, so extracting a transaction helper
// keeps coverage without an exemption that could hide a later missing audit.
func TestEveryMutatingRouteIsAudited(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "server", "server.go"))
	if err != nil {
		t.Fatalf("read server.go: %v", err)
	}
	byName := map[string]handlerFunc{}
	for _, hf := range handlerFuncs(t) {
		byName[hf.Name] = hf
	}
	reRoute := regexp.MustCompile(`"(?:POST|PUT|PATCH|DELETE) (/api[^"]*)"[^\n]*?(?:h|ah)\.([A-Za-z0-9_]+)`)
	reAudit := regexp.MustCompile(`\.(?:audit|auditTx|auditAs|auditChange|auditChangeTx|auditInsert|auditCreated|auditCreatedTx|auditDeleted|auditDeletedTx|AuditSystem)\(`)

	// A guard that silently skips what it cannot parse is worse than no guard: the one
	// route registered in a shape the pattern misses would be exactly the unaudited
	// one. So first prove the pattern still sees EVERY mutating route literal, and only
	// then judge the handlers. Today all 93 match, on one line each, receiver h or ah.
	reAnyRoute := regexp.MustCompile(`"(?:POST|PUT|PATCH|DELETE) /api[^"]*"`)
	total := len(reAnyRoute.FindAllString(string(src), -1))
	matches := reRoute.FindAllStringSubmatch(string(src), -1)
	if len(matches) != total {
		t.Fatalf("this guard parsed %d of %d mutating route registrations — the %d it could not read "+
			"would be checked by nothing at all. A route was probably registered across several lines "+
			"or with a new receiver; widen reRoute (or move it to go/ast) before trusting this test again.",
			len(matches), total, total-len(matches))
	}

	var bad, unknown []string
	for _, m := range matches {
		path, name := m[1], m[2]
		if _, ok := auditExemptHandlers[name]; ok {
			continue
		}
		hf, ok := byName[name]
		if !ok {
			// Not skipped quietly: a handler this package cannot see is a handler this
			// guard cannot vouch for, and that has to be visible.
			unknown = append(unknown, path+" -> "+name)
			continue
		}
		if !reAudit.MatchString(hf.Reach) {
			bad = append(bad, path+" -> "+name+" ("+hf.File+")")
		}
	}
	sort.Strings(bad)
	sort.Strings(unknown)
	if len(unknown) > 0 {
		t.Errorf("route handler(s) not found in this package, so their audit coverage is unverified:\n  %s",
			strings.Join(unknown, "\n  "))
	}
	if len(bad) > 0 {
		t.Fatalf("mutating route(s) write no audit entry — every state-changing action must be\n"+
			"provable. Add an audit call, or add the handler to auditExemptHandlers WITH a reason:\n  %s",
			strings.Join(bad, "\n  "))
	}
}

// A stale exemption is worse than none: it silences a handler nobody remembers.
func TestAuditExemptionsAreAllLive(t *testing.T) {
	byName := map[string]bool{}
	for _, hf := range handlerFuncs(t) {
		byName[hf.Name] = true
	}
	for name, reason := range auditExemptHandlers {
		if !byName[name] {
			t.Errorf("auditExemptHandlers lists %q (%s) but no such handler exists any more", name, reason)
		}
		if strings.TrimSpace(reason) == "" {
			t.Errorf("exemption for %q has no reason", name)
		}
	}
}
