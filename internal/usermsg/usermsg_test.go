package usermsg

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"maps"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode"
)

// english finds words that no German sentence of the app has; german finds the reverse.
var (
	english = regexp.MustCompile(`(?i)\b(a|and|are|be|been|by|cannot|could|does|failed|for|has|have|invalid|is|it|missing|must|not|of|only|or|out|required|the|this|to|too|unknown|with|you|expired|exceeded|error|unavailable|found|locked|busy|disabled|needs?|gone|empty|changed|already|exceeds|canceled)\b`)
	german  = regexp.MustCompile(`(?i)[äöüß]|\b(bei|bereits|bitte|das|dem|den|der|die|ein|eine|einen|er|fehl\w*|ist|kein\w*|leere|muss|nicht|noch|nur|oder|schon|sind|und|unbekannte\w*|von|wurde|wir|zu|zuerst|als)\b`)
	sql     = regexp.MustCompile(`\b(SELECT|WHERE|FROM|AND|OR|ORDER BY|INSERT|UPDATE|CASE|EXISTS|DELETE|LIMIT|RETURNING|THEN|LIKE|JOIN|SET|IS NOT)\b|\$[0-9]|\n|::|<`)
)

// senders take a text for the page: as an answer, or as an error that a caller shows as it is.
var senders = map[string]bool{
	"writeError": true, "serverError": true, "writeJSONError": true, "writeMultipartError": true,
	"writeStatusError": true, "writeConflict": true, "writeDraftConflict": true, "changedConflict": true,
	"German": true, "New": true, "errImage": true, "fail": true, "bad": true,
}

// unseen are the English texts that stay on the server: errors that only a log or the calling
// code sees.
var unseen = map[string]bool{
	"invalid trusted-proxy CIDR ":                        true,
	"invalid credentials":                                true,
	"credential changed during login":                    true,
	"no valid session":                                   true,
	"encryption not configured":                          true,
	"ciphertext too short":                               true,
	"webauthn backend error":                             true,
	"auth: session ended during passkey registration":    true,
	"unknown passkey user handle":                        true,
	"auth: passkey suspended after clone warning":        true,
	"agreement has an invoiced period":                   true,
	"agreement has settlement history":                   true,
	"audit export: write failed":                         true,
	"restore form field is too long":                     true,
	"invoice already canceled":                           true,
	"invoice person not found":                           true,
	"no open invoice items":                              true,
	"idempotency conflict winner not visible":            true,
	"delete check: roll back":                            true,
	"spot gone":                                          true,
	"hall gone":                                          true,
	"no cpi value for month":                             true,
	"indexation inputs changed":                          true,
	"invoice is canceled":                                true,
	"smtp is not configured":                             true,
	"person has no e-mail address":                       true,
	"maintenance task already running elsewhere":         true,
	"no ceremony in progress":                            true,
	"pause spot changed while it was locked":             true,
	"settlement raced":                                   true,
	"idempotency key reused with a different payment":    true,
	"the first request's row is gone":                    true,
	"payment is managed by a period settlement":          true,
	"customer export exceeds archive limit":              true,
	"recorded payments":                                  true,
	"open access loans":                                  true,
	"protected vehicle attachment":                       true,
	"vehicles changed since the confirmation":            true,
	"accepted contract evidence":                         true,
	"person changed while anonymizing":                   true,
	"image processing is busy":                           true,
	"photo not on this vehicle":                          true,
	"apply is only for contact_update":                   true,
	"person is anonymized":                               true,
	"vehicle changed while its dimensions were set":      true,
	"spot not in hall":                                   true,
	"payments changed while preparing tax export":        true,
	"tax export receipts exceed temporary storage limit": true,
	"tax export receipt limit must be positive":          true,
	"tax preview must contain valid utf-8":               true,
	"tax preview requires one json value":                true,
	"tax preview nesting is too deep":                    true,
	"duplicate or invalid tax preview field":             true,
	"waitlist entry is not open":                         true,
	"browser restore is disabled":                        true,
	"another restore is already active":                  true,
	"restore job belongs to another instance":            true,
	"restore coordinator heartbeat expired":              true,
	"restore controller requires a context":              true,
	"restore controller requires a database pool":        true,
	"restore submission is incomplete":                   true,
	"restore terminal phase is invalid":                  true,
}

type source struct{ text, at string }

// texts returns the English texts in the source of dir that can reach the page: what a sender
// gets, what stands in a message field, and what is returned or assigned as a text.
func texts(t *testing.T, dir string) (found []source, all map[string]bool) {
	t.Helper()
	all = map[string]bool{}
	fset := token.NewFileSet()
	add := func(e ast.Expr, sent bool) {
		ast.Inspect(e, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.FuncLit: // its own statements are visited on their own
				return false
			case *ast.CallExpr: // a text that is only looked up, compared or logged
				return called(n) == "Sprintf"
			case *ast.BasicLit:
				s, err := strconv.Unquote(n.Value)
				if n.Kind != token.STRING || err != nil || !strings.Contains(strings.TrimSpace(s), " ") || german.MatchString(s) || sql.MatchString(s) {
					return true
				}
				// Go writes its errors small: such a text is English even without a word of the list.
				if english.MatchString(s) || sent && unicode.IsLower([]rune(s)[0]) {
					found = append(found, source{s, fset.Position(n.Pos()).String()})
				}
			}
			return true
		})
	}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.BasicLit:
				if s, err := strconv.Unquote(n.Value); err == nil && n.Kind == token.STRING {
					all[s] = true
				}
			case *ast.CallExpr:
				if senders[called(n)] {
					for _, arg := range n.Args {
						add(arg, true)
					}
				}
			case *ast.KeyValueExpr:
				if key := keyOf(n.Key); key == "error" || key == "msg" || key == "message" {
					add(n.Value, true)
				}
			case *ast.ReturnStmt:
				for _, e := range n.Results {
					add(e, false)
				}
			case *ast.AssignStmt:
				for _, e := range n.Rhs {
					add(e, false)
				}
			case *ast.ValueSpec:
				for _, e := range n.Values {
					add(e, false)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return found, all
}

func called(c *ast.CallExpr) string {
	switch f := c.Fun.(type) {
	case *ast.Ident:
		return f.Name
	case *ast.SelectorExpr:
		return f.Sel.Name
	}
	return ""
}

func keyOf(e ast.Expr) string {
	switch k := e.(type) {
	case *ast.Ident:
		return k.Name
	case *ast.BasicLit:
		s, _ := strconv.Unquote(k.Value)
		return s
	}
	return ""
}

// Every English text of the server that can reach the page has a German one, and the table
// holds none that the source no longer has.
func TestEveryMessageIsGerman(t *testing.T) {
	all, used := map[string]bool{}, map[string]bool{}
	count := 0
	for _, dir := range []string{"auth", "handlers", "restorectl", "server"} {
		found, literals := texts(t, filepath.Join("..", dir))
		maps.Copy(all, literals)
		for _, s := range found {
			count++
			if unseen[s.text] {
				used[s.text] = true
			} else if out := German(s.text); out == s.text {
				t.Errorf("%s: %q reaches the page in English: add it to messages.go (or to unseen here, if only the server reads it)", s.at, s.text)
			}
		}
	}
	if count < 1000 {
		t.Errorf("only %d texts found: the search misses the handlers", count)
	}
	for _, text := range slices.Sorted(maps.Keys(messages)) {
		if !all[text] {
			t.Errorf("messages has %q, which the source no longer holds", text)
		}
		if out := messages[text]; english.MatchString(out) || strings.TrimSpace(out) == "" {
			t.Errorf("%q becomes %q: not German", text, out)
		}
	}
	for text := range unseen {
		if !used[text] {
			t.Errorf("unseen has %q, which the source no longer holds", text)
		}
	}
}

func TestGerman(t *testing.T) {
	for in, want := range map[string]string{
		"vehicle not found":             "Dieses Gefährt gibt es nicht mehr",
		"end_date must be YYYY-MM-DD":   "Ende: Bitte ein gültiges Datum eingeben",
		"search query is too long":      "Suche: Die Eingabe ist zu lang",
		"amount must be greater than 0": "Betrag: Der Wert muss größer als 0 sein",
		"decrypt failed (wrong key or corrupt file): cipher: message authentication failed": "Die Sicherung lässt sich nicht entschlüsseln: Der Schlüssel ist falsch oder die Datei beschädigt",
		"backup stream has trailing data": archiveDamaged,
		// Codes the page acts on, and what is German already.
		"reauth_required":             "reauth_required",
		"2fa_enrollment_required":     "2fa_enrollment_required",
		"2fa_authentication_required": "2fa_authentication_required",
		"password_login_disabled":     "password_login_disabled",
		"Beleg fehlt":                 "Beleg fehlt",
		"":                            "",
	} {
		if got := German(in); got != want {
			t.Errorf("German(%q) = %q, want %q", in, got, want)
		}
	}
}
