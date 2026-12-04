package server

import (
	"bytes"
	"io/fs"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/preining/parkrr/web"
)

// unversionedImport finds a sibling module path without a ?v= fingerprint, in
// any JavaScript quote, anywhere in a module. That includes what
// fingerprintModules leaves as written: a dynamic import() of a string or
// template literal, or an import declaration below the module's first statement.
var unversionedImport = regexp.MustCompile("[\"'`]\\./[A-Za-z0-9_.-]+\\.js[\"'`]")

// dynamicImport is an import() call, whatever its argument. It is searched in
// jsCode's output, where comments are blanks: import /* lazy */ (url) matches.
var dynamicImport = regexp.MustCompile(`\bimport\s*\(`)

// bareLoads lists what in a served module can still load a sibling by its bare
// URL: a sibling path without a fingerprint, in any quote, and every dynamic
// import(), whose argument fingerprintModules never rewrites (a template like
// `./${name}.js` has no path to match). The SPA uses no import(); one would need
// fingerprinting in static_modules.go first. An import mentioned in a comment, a
// string or a regex literal is no call and does not count.
func bareLoads(body []byte) []string {
	return append(unversionedImport.FindAllString(string(body), -1), dynamicImport.FindAllString(string(jsCode(body)), -1)...)
}

// regexAfter are the keywords after which a slash starts a regex literal.
// They are reserved words in a module; "of" is not, and may name a variable.
var regexAfter = map[string]bool{"return": true, "typeof": true, "instanceof": true, "in": true,
	"new": true, "delete": true, "void": true, "throw": true, "case": true, "do": true, "else": true,
	"yield": true, "await": true}

// statementParen are the keywords whose (condition) a regex literal may follow:
// if (ok) /re/.test(s).
var statementParen = map[string]bool{"if": true, "while": true, "for": true, "with": true}

// jsCode returns src with the text of its comments, strings, template literals
// and regex literals blanked out (newlines kept), so a pattern searched in the
// result matches code only. Template substitutions (${…}) stay code.
//
// A slash starts a regex literal where an expression may begin: at the start,
// after an operator or opening punctuation, after a keyword such as return, and
// after the ")" closing an if, while, for or with condition. It divides after a
// name, a number, a property (counts.of, even a.return), a postfix ++ or --, "]"
// and any other ")".
func jsCode(src []byte) []byte {
	out := bytes.Clone(src)
	blank := func(from, to int) {
		for i := from; i < to && i < len(out); i++ {
			if out[i] != '\n' {
				out[i] = ' '
			}
		}
	}
	var substs []int  // the brace depth at which each open ${ closes
	var parens []bool // per open "(": whether it holds a statement's condition
	depth, regexOK := 0, true
	// text blanks template text from i up to and including its closing backtick,
	// or up to a ${ that opens a substitution, and returns the position after.
	text := func(i int) int {
		for i < len(src) {
			switch {
			case src[i] == '\\':
				blank(i, i+2)
				i += 2
			case src[i] == '`':
				regexOK = false
				return i + 1
			case src[i] == '$' && i+1 < len(src) && src[i+1] == '{':
				substs = append(substs, depth)
				depth++
				regexOK = true
				return i + 2
			default:
				blank(i, i+1)
				i++
			}
		}
		return i
	}
	for i := 0; i < len(src); {
		c := src[i]
		switch {
		case bytes.HasPrefix(src[i:], []byte("//")):
			end := bytes.IndexByte(src[i:], '\n')
			if end < 0 {
				end = len(src) - i
			}
			blank(i, i+end)
			i += end
		case bytes.HasPrefix(src[i:], []byte("/*")):
			end := len(src)
			if j := bytes.Index(src[i+2:], []byte("*/")); j >= 0 {
				end = i + 2 + j + 2
			}
			blank(i, end)
			i = end
		case c == '\'' || c == '"':
			end := closeQuoted(src, i+1, c)
			blank(i+1, end)
			i, regexOK = end+1, false
		case c == '`':
			i = text(i + 1)
		case c == '/' && regexOK:
			if end := closeQuoted(src, i+1, '/'); end < len(src) && src[end] == '/' {
				blank(i+1, end)
				i, regexOK = end+1, false
			} else {
				i++ // no closing slash on this line: a division after all
			}
		case c == '{':
			depth++
			i, regexOK = i+1, true
		case c == '}':
			depth--
			if n := len(substs); n > 0 && substs[n-1] == depth {
				substs = substs[:n-1]
				i = text(i + 1)
			} else {
				i, regexOK = i+1, true
			}
		case isIdentByte(c):
			j := i
			for j < len(src) && isIdentByte(src[j]) {
				j++
			}
			i, regexOK = j, !afterDot(out, i) && regexAfter[string(src[i:j])]
		case c == '(':
			word, wordAt := lastWord(out, i)
			parens = append(parens, statementParen[word] && !afterDot(out, wordAt))
			i, regexOK = i+1, true
		case c == ')':
			regexOK = false
			if n := len(parens); n > 0 {
				regexOK, parens = parens[n-1], parens[:n-1]
			}
			i++
		case c == ']':
			i, regexOK = i+1, false
		case (c == '+' || c == '-') && i+1 < len(src) && src[i+1] == c:
			// Postfix after an operand (i++ / 2), else prefix (++i).
			b := skipBlanksBack(out, i)
			postfix := b > 0 && (isIdentByte(out[b-1]) || out[b-1] == ')' || out[b-1] == ']')
			i, regexOK = i+2, !postfix
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			i++
		default:
			i, regexOK = i+1, true
		}
	}
	return out
}

// skipBlanksBack returns the position just after the last code byte before i
// in code, skipping whitespace (and comments, which code holds as blanks).
func skipBlanksBack(code []byte, i int) int {
	for i > 0 && (code[i-1] == ' ' || code[i-1] == '\t' || code[i-1] == '\n' || code[i-1] == '\r') {
		i--
	}
	return i
}

// afterDot reports whether the name starting at i is a property, being preceded
// by "." or "?." (counts.of), but not by a spread "...".
func afterDot(code []byte, i int) bool {
	b := skipBlanksBack(code, i)
	return b > 0 && code[b-1] == '.' && (b < 2 || code[b-2] != '.')
}

// lastWord returns the name or keyword ending right before i in code, and where
// it starts; "" if the last code before i is no name.
func lastWord(code []byte, i int) (string, int) {
	end := skipBlanksBack(code, i)
	start := end
	for start > 0 && isIdentByte(code[start-1]) {
		start--
	}
	return string(code[start:end]), start
}

// closeQuoted returns the position of the quote closing the string or regex
// literal whose text starts at i, skipping escapes and, in a regex, the slashes
// of a [character class]. An unterminated literal ends at the line's end.
func closeQuoted(src []byte, i int, quote byte) int {
	inClass := false
	for ; i < len(src); i++ {
		switch c := src[i]; {
		case c == '\\':
			i++
		case c == '\n':
			return i
		case quote == '/' && c == '[':
			inClass = true
		case quote == '/' && c == ']':
			inClass = false
		case c == quote && !inClass:
			return i
		}
	}
	return len(src)
}

// isIdentByte reports whether c can be part of a name, keyword or number.
func isIdentByte(c byte) bool {
	return c == '_' || c == '$' || c >= 0x80 || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// versionedImport captures a fingerprinted relative specifier and its hash.
var versionedImport = regexp.MustCompile(`["']\./([A-Za-z0-9_.-]+\.js)\?v=([0-9a-f]{10})["']`)

func TestFingerprintModulesRewritesEveryImportForm(t *testing.T) {
	leaf := "export const x = 1;\n"
	app := "/* header */\n" +
		`import{y as a}from"./lib.js";` + // minified named import
		"import './leaf.js';\n" + // side effect
		"// a note between the imports\n" +
		`import * as all from "./leaf.js"; import def, { x as z } from './leaf.js'` + "\n" +
		`export * from "./leaf.js";export { x } from './leaf.js';` + // re-exports
		`import pkg from "some-package";` + // not a sibling: left alone, scanning goes on
		`const s = "/js/leaf.js";` + "\n"
	fsys := fstest.MapFS{
		"js/leaf.js":   {Data: []byte(leaf)},
		"js/lib.js":    {Data: []byte("import { x } from './leaf.js';\nexport const y = x;\n")},
		"js/app.js":    {Data: []byte(app)},
		"js/notes.txt": {Data: []byte("from './leaf.js'")},
		"js/sub/x.js":  {Data: []byte("export {};\n")},
	}
	served, err := fingerprintModules(fsys)
	if err != nil {
		t.Fatal(err)
	}
	if len(served) != 3 {
		t.Fatalf("served %d files, want the three JS files of js/", len(served))
	}
	if string(served["js/leaf.js"]) != leaf {
		t.Fatalf("a module without imports must be served unchanged: %q", served["js/leaf.js"])
	}
	leafV, libV := contentHash([]byte(leaf)), contentHash(served["js/lib.js"])
	if lib := string(served["js/lib.js"]); !strings.Contains(lib, "from './leaf.js?v="+leafV+"'") {
		t.Fatalf("lib.js: %s", lib)
	}
	want := strings.NewReplacer(`"./lib.js"`, `"./lib.js?v=`+libV+`"`, `'./leaf.js'`, `'./leaf.js?v=`+leafV+`'`,
		`"./leaf.js"`, `"./leaf.js?v=`+leafV+`"`).Replace(app)
	if got := string(served["js/app.js"]); got != want {
		t.Fatalf("app.js served as\n%s\nwant\n%s", got, want)
	}
}

// A change to the leaf of app.js -> lib.js -> leaf.js reaches app.js, although
// app.js's own source did not change and it does not import the leaf itself.
func TestFingerprintModulesPropagateThroughTheImportChain(t *testing.T) {
	fsys := fstest.MapFS{
		"js/leaf.js": {Data: []byte("export const x = 1;\n")},
		"js/lib.js":  {Data: []byte("import { x } from './leaf.js';\nexport const y = x;\n")},
		"js/app.js":  {Data: []byte("import { y } from './lib.js';\nconsole.log(y);\n")},
	}
	before, err := fingerprintModules(fsys)
	if err != nil {
		t.Fatal(err)
	}
	fsys["js/leaf.js"] = &fstest.MapFile{Data: []byte("export const x = 2;\n")}
	after, err := fingerprintModules(fsys)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"js/lib.js", "js/app.js"} {
		if contentHash(after[name]) == contentHash(before[name]) {
			t.Errorf("%s kept its fingerprint after its (transitive) import changed", name)
		}
	}
}

// Only the declarations heading a module count. Text that merely looks like an
// import, in a comment or a string after the first statement, neither fakes a
// cycle or a missing module nor gets rewritten; a dynamic import() stays as written.
func TestFingerprintModulesIgnoreImportLookalikes(t *testing.T) {
	lib := "export const y = 1;\n"
	app := "import { y } from './lib.js';\n" +
		"const help = \"import './gone.js'\";\n" +
		"// import './app.js';\n" +
		"/* export * from './gone.js' */\n" +
		"const later = () => import('./lib.js');\n"
	fsys := fstest.MapFS{
		"js/lib.js": {Data: []byte(lib)},
		"js/app.js": {Data: []byte(app)},
	}
	served, err := fingerprintModules(fsys)
	if err != nil {
		t.Fatalf("lookalikes were taken for imports: %v", err)
	}
	want := strings.Replace(app, "from './lib.js'", "from './lib.js?v="+contentHash([]byte(lib))+"'", 1)
	if got := string(served["js/app.js"]); got != want {
		t.Fatalf("app.js served as\n%s\nwant\n%s", got, want)
	}
}

// fingerprintModules rewrites only the declarations heading a module, so any
// other load of a sibling keeps its bare URL. bareLoads, the guard over the
// embedded files, must flag each of them, but no comment that mentions an import.
func TestBareLoadsFlagWhatTheRewriteLeaves(t *testing.T) {
	serve := func(src string) []byte {
		t.Helper()
		served, err := fingerprintModules(fstest.MapFS{
			"js/lib.js": {Data: []byte("export const y = 1;\n")},
			"js/app.js": {Data: []byte(src)},
		})
		if err != nil {
			t.Fatal(err)
		}
		return served["js/app.js"]
	}
	for name, src := range map[string]string{
		"template literal":      "const load = () => import(`./lib.js`);\n",
		"interpolated template": "const load = (name) => import(`./${name}.js`);\n",
		"quoted dynamic import": "const load = () => import('./lib.js');\n",
		"spaced dynamic import": "const load = (url) => import (url);\n",
		"late declaration":      "console.log(1);\nimport { y } from \"./lib.js\";\n",
	} {
		if body := serve(src); bareLoads(body) == nil {
			t.Errorf("%s: the guard misses the bare load in %q", name, body)
		}
	}
}

// bareLoads finds import() calls in code only: through comments placed between
// the tokens, past strings that hold "//", and inside template substitutions,
// but not in the text of comments, strings, templates or regex literals. Whether
// a slash divides or opens a regex literal depends on the token before it.
func TestBareLoadsReadOnlyCode(t *testing.T) {
	for src, want := range map[string]bool{
		"const load = (url) => import /* lazy */ (url);":                    true,
		"const load = (url) => import // lazy\n(url);":                      true,
		`const label = "x // y"; const load = () => import(url);`:           true,
		`const re = /["'/]/g; const load = () => import(url);`:              true,
		"const r = a / b; const load = () => import(url); const s = c / d;": true,
		"const t = `${import(url)}`;":                                       true,
		"const t = `a ${`b ${c}`} d`; import(url);":                         true,
		// A slash after these divides; read as a regex, it would hide the call.
		"const n = counts.of / 2; import(url); const m = 6 / 3;":        true,
		"const of = 4; const n = of / 2; import(url); const m = 6 / 3;": true,
		"const n = a?.return / 2; import(url); const m = 6 / 3;":        true,
		"let i = 1; const n = i++ / 2; import(url); const m = 6 / 3;":   true,
		"const n = f(x) / 2; import(url); const m = 6 / 3;":             true,
		// After an if or while condition, a slash starts a regex literal.
		`if (ok) /"/.test(s); import(url); const q = "a";`:                      true,
		`while (ok) /'/.exec(s); import(url); const q = 'a';`:                   true,
		"// CSV bulk import (editor+)\nconst a = 1;":                            false,
		"/*\n * import (later)\n */\nconst a = 1;":                              false,
		"const x = 1; // import (x)":                                            false,
		`const s = "import (x)", q = 'import (y)', u = "https://a.example/";`:   false,
		"const t = `import (x) ${a} import (y)`;":                               false,
		`const re = /import \(/; if (re.test(s)) { return /import\(/.source; }`: false,
		`if (ok) /import\(/.test(s); while (ok) /import\(/.exec(s);`:            false,
	} {
		if got := bareLoads([]byte(src)) != nil; got != want {
			t.Errorf("%q: flagged %v, want %v (code: %q)", src, got, want, jsCode([]byte(src)))
		}
	}
}

func TestFingerprintModulesRejectsCyclesAndMissingModules(t *testing.T) {
	for name, fsys := range map[string]fstest.MapFS{
		"cycle": {
			"js/a.js": {Data: []byte("import './b.js';\n")},
			"js/b.js": {Data: []byte("import './a.js';\n")},
		},
		"missing": {
			"js/a.js": {Data: []byte("import { x } from './gone.js';\n")},
		},
	} {
		if _, err := fingerprintModules(fsys); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
}

// CI minifies app.js with esbuild before building the image; this is the real
// prefix esbuild 0.28.2 produces for it.
func TestFingerprintModulesHandlesEsbuildOutput(t *testing.T) {
	const minified = `import{createAPI as Af}from"./api.js";import{createTaxReview as zf}from"./tax-review.js";` +
		`import{createTaxImport as Cf}from"./tax-import.js";import{createRevenueChart as Df}from"./revenue-chart.js";(()=>{"use strict";})();`
	fsys := fstest.MapFS{"js/app.js": {Data: []byte(minified)}}
	for _, m := range []string{"api.js", "tax-review.js", "tax-import.js", "revenue-chart.js"} {
		fsys["js/"+m] = &fstest.MapFile{Data: []byte("export const " + strings.ReplaceAll(strings.TrimSuffix(m, ".js"), "-", "_") + " = 1;\n")}
	}
	served, err := fingerprintModules(fsys)
	if err != nil {
		t.Fatal(err)
	}
	app := string(served["js/app.js"])
	if left := unversionedImport.FindAllString(app, -1); left != nil {
		t.Fatalf("unversioned imports left in minified app.js: %v", left)
	}
	if got := len(versionedImport.FindAllString(app, -1)); got != 4 {
		t.Fatalf("%d versioned imports, want 4: %s", got, app)
	}
}

// The embedded SPA: no module is imported by a bare URL, and every fingerprint
// names the module exactly as it is served.
func TestEmbeddedModulesCarryMatchingFingerprints(t *testing.T) {
	staticFS, err := fs.Sub(web.StaticFS, "static")
	if err != nil {
		t.Fatal(err)
	}
	served, err := fingerprintModules(staticFS)
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range served {
		if left := bareLoads(body); left != nil {
			t.Errorf("%s can load a sibling by its bare URL: %v", name, left)
		}
		for _, m := range versionedImport.FindAllStringSubmatch(string(body), -1) {
			if dep, ok := served["js/"+m[1]]; !ok || contentHash(dep) != m[2] {
				t.Errorf("%s imports %s?v=%s, which is not the served module", name, m[1], m[2])
			}
		}
	}
	if !regexp.MustCompile(`["']\./revenue-chart\.js\?v=[0-9a-f]{10}["']`).Match(served["js/app.js"]) {
		t.Fatal("app.js does not import the revenue chart by a fingerprinted URL")
	}
}

// Through the real server: the shell names app.js by the hash of what /js/app.js
// serves, and app.js names the revenue chart by the hash of what that URL serves.
// Versioned responses are immutable; the bare URL serves the same bytes.
func TestServerServesModulesUnderTheirFingerprints(t *testing.T) {
	h := newTestServer(t)
	shell := doReq(t, h, http.MethodGet, "/", nil).Body.String()
	m := regexp.MustCompile(`/js/app\.js\?v=([0-9a-f]{10})"`).FindStringSubmatch(shell)
	if m == nil {
		t.Fatal("the shell does not load a fingerprinted app.js")
	}
	app := doReq(t, h, http.MethodGet, "/js/app.js?v="+m[1], nil)
	if app.Code != http.StatusOK || contentHash(app.Body.Bytes()) != m[1] {
		t.Fatalf("app.js?v=%s: status %d, served hash %s", m[1], app.Code, contentHash(app.Body.Bytes()))
	}
	if ct := app.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/javascript") {
		t.Errorf("app.js Content-Type %q: a module script needs a JavaScript type (nosniff)", ct)
	}
	if cc := app.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("fingerprinted app.js Cache-Control %q", cc)
	}
	if bare := doReq(t, h, http.MethodGet, "/js/app.js", nil); bare.Body.String() != app.Body.String() {
		t.Error("the bare /js/app.js serves other bytes than the fingerprinted one")
	}
	rc := regexp.MustCompile(`["']\./revenue-chart\.js\?v=([0-9a-f]{10})["']`).FindStringSubmatch(app.Body.String())
	if rc == nil {
		t.Fatal("app.js does not import the revenue chart by a fingerprinted URL")
	}
	chart := doReq(t, h, http.MethodGet, "/js/revenue-chart.js?v="+rc[1], nil)
	if chart.Code != http.StatusOK || contentHash(chart.Body.Bytes()) != rc[1] ||
		!strings.Contains(chart.Body.String(), "export function createRevenueChart") {
		t.Fatalf("revenue-chart.js?v=%s: status %d, served hash %s", rc[1], chart.Code, contentHash(chart.Body.Bytes()))
	}
}
