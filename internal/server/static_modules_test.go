package server

import (
	"bytes"
	"fmt"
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

// bareLoads lists what in a served module can still load a sibling by its bare
// URL: a sibling path without a fingerprint, in any quote, and every place below
// the module's heading declarations where the keyword import may start a load
// fingerprintModules does not rewrite. That covers an import() call, whatever
// its argument (a template like `./${name}.js` has no path to match), and an
// import declaration further down. The SPA has neither; one would need
// fingerprinting in static_modules.go first.
func bareLoads(body []byte) []string {
	return append(unversionedImport.FindAllString(string(body), -1), lateImports(body)...)
}

// importProse is text in the SPA that names an import where the bytes around
// the word cannot rule out the keyword. None of it is valid code, so allowing
// it hides no load. Add to it only text that cannot be code.
var importProse = []string{
	"CSV bulk import (editor+)",     // app.js, a comment
	"surfaced as an import failure", // app.js, a comment
	"zuordnen import'",              // app.js, the end of a search keyword string
}

// lateImports lists, as "line N: …", each place below the heading declarations
// of body where the keyword import may start a module load.
//
// It reads raw bytes, with no notion of comments, strings or regex literals, so
// none of them can hide a call from it. That is complete because import is a
// reserved word: it cannot be spelled with escapes, so every load contains these
// six bytes. The price is that text merely naming an import counts too, unless
// the bytes around the word rule out the keyword (mayStartLoad) or importProse
// lists it. A false hit fails the test, visibly; a missed load would not.
func lateImports(body []byte) []string {
	const word = "import"
	_, i := moduleImports(body)
	var hits []string
	for {
		j := bytes.Index(body[i:], []byte(word))
		if j < 0 {
			return hits
		}
		at := i + j
		i = at + len(word)
		if !mayStartLoad(body, at, at+len(word)) || isImportProse(body, at) {
			continue
		}
		from, to := max(0, at-24), min(len(body), at+len(word)+16)
		hits = append(hits, fmt.Sprintf("line %d: %q", bytes.Count(body[:at], []byte("\n"))+1, body[from:to]))
	}
}

// mayStartLoad reports whether the word import at body[at:end] may be the
// keyword starting an import() call or an import declaration. The keyword is
// only ever followed by "(", ".meta", whitespace or a comment, or, starting a
// declaration, by "{", "*" or a quote. Anything else rules it out.
func mayStartLoad(body []byte, at, end int) bool {
	p, n := byte(' '), byte(' ') // the edges of the file count as whitespace
	if at > 0 {
		p = body[at-1]
	}
	if end < len(body) {
		n = body[end]
	}
	switch {
	case isASCIINameByte(p) || isASCIINameByte(n):
		return false // part of a longer name: importieren, reimport
	case p == '.' && (at < 2 || body[at-2] != '.'):
		return false // a property, api.import or a?.import (a spread ... is no dot)
	case n == '.':
		return false // import.meta, which loads nothing
	case n == '(' || n <= ' ' || n >= 0x80:
		return true // a call, or whitespace (any, Unicode too) before the next token
	case n == '/':
		return end+1 < len(body) && (body[end+1] == '/' || body[end+1] == '*') // a comment
	case n == '{' || n == '*' || n == '"' || n == '\'':
		// Only a declaration goes on like this, and it starts a statement: at the
		// start of a line, after whitespace, ";", "}" or a comment's "*/".
		return p <= ' ' || p >= 0x80 || p == ';' || p == '}' || p == '/'
	}
	return false // "-", ":", ",", ")" and the like: import-errors, '/import/x'
}

// isImportProse reports whether the word import at body[at:] is part of a
// phrase listed in importProse.
func isImportProse(body []byte, at int) bool {
	for _, phrase := range importProse {
		off := strings.Index(phrase, "import")
		if at >= off && bytes.HasPrefix(body[at-off:], []byte(phrase)) {
			return true
		}
	}
	return false
}

// isASCIINameByte reports whether c is an ASCII byte JavaScript allows in a
// name. Other bytes may be Unicode whitespace, so they never extend a name here.
func isASCIINameByte(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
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

// bareLoads flags the keyword import wherever it may start a load, whatever
// surrounds it, including each case that fooled the comment-, string- and
// regex-aware scanner it replaced. Text that merely names an import is flagged
// too where the bytes around the word allow the keyword: on purpose, the price
// of reading raw bytes. Where they rule it out, or importProse lists it, it is
// not.
func TestBareLoadsFlagEveryImportKeyword(t *testing.T) {
	for src, want := range map[string]bool{
		"const n = counts.of / 2; import(url); const m = 6 / 3;":                                        true,
		"for (const x of /\"/.source) {} import(url); const q = \"\";":                                  true,
		"async function f(xs) { for await (const x of xs) /\"/.test(x); import(url); const q = \"\"; }": true,
		"const load = (url) => import /* lazy */ (url);":                                                true,
		"const load = (url) => import/* lazy */(url);":                                                  true,
		"const load = (url) => import// lazy\n(url);":                                                   true,
		`const label = "x // y"; const load = () => import(url);`:                                       true,
		"const load = (url) => import\u00a0(url);":                                                      true,
		"const load = (url) => import\u2028(url);":                                                      true,
		"const n = x-import(url), all = [...import(url)];":                                              true,
		"console.log(1);\nimport{ y }from'some-pkg';":                                                   true,
		"console.log(1);/* c */import*as m from'some-pkg';":                                             true,
		"// a note\u2028import(url);":                                                                   true, // U+2028 ends the comment
		`const s = "import (x)";`:                                                                       true, // a string, flagged on purpose
		"const a = 1; // load it later: import (x)":                                                     true, // a comment, likewise
		"const meta = import.meta.url;":                                                                 false,
		"api.import(file); a?.import(file);":                                                            false,
		"const cls = 'import-errors', url = '/import/persons', up = '/bank-import';":                    false,
		"const audit = { import: 'Import' }, w = importieren + reimport;":                               false,
		"const a = 1; // CSV bulk import (editor+): opens a dialog":                                     false,
	} {
		if got := bareLoads([]byte(src)); (got != nil) != want {
			t.Errorf("%q: flagged %v, want flagged %v", src, got, want)
		}
	}
}

// JavaScript ends a // comment at LF, CR, U+2028 and U+2029, and allows any
// Unicode space between the tokens of a declaration. The heading is read past
// all of them, so every import in it is fingerprinted; LF is the control.
func TestFingerprintModulesReadJavaScriptWhitespace(t *testing.T) {
	for name, sep := range map[string]string{"LF": "\n", "CR": "\r", "CRLF": "\r\n", "U+2028": "\u2028", "U+2029": "\u2029"} {
		app := "// note" + sep + "import { x } from './lib.js';" + sep +
			"// more" + sep + "import\u00a0{\u2028x as y\ufeff}\u3000from\u2029\"./lib.js\";" + sep + "console.log(x, y);\n"
		served, err := fingerprintModules(fstest.MapFS{
			"js/lib.js": {Data: []byte("export const x = 1;\n")},
			"js/app.js": {Data: []byte(app)},
		})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got := served["js/app.js"]
		if n := len(versionedImport.FindAll(got, -1)); n != 2 {
			t.Errorf("%s: %d of 2 imports fingerprinted: %q", name, n, got)
		}
		if left := bareLoads(got); left != nil {
			t.Errorf("%s: bare loads left: %v", name, left)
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
	if !regexp.MustCompile(`["']\./revenue-chart\.js\?v=[0-9a-f]{10}["']`).Match(served["js/route-modules.js"]) {
		t.Fatal("route modules do not load the revenue chart by its fingerprint")
	}
}

func TestFingerprintWorkerAssets(t *testing.T) {
	versions := map[string]string{"js/app.js": "abc", "css/style.css": "def"}
	for _, quote := range []string{"'", `"`} {
		src := fmt.Sprintf("const shell=[%[1]s/js/app.js%[1]s,%[1]s/css/style.css%[1]s]", quote)
		want := fmt.Sprintf("const shell=[%[1]s/js/app.js?v=abc%[1]s,%[1]s/css/style.css?v=def%[1]s]", quote)
		if got := string(fingerprintWorkerAssets([]byte(src), versions)); got != want {
			t.Errorf("worker = %s, want %s", got, want)
		}
	}
}

// Through the real server: the shell names app.js by the hash of what /js/app.js
// serves, and app.js names the revenue chart by the hash of what that URL serves.
// Versioned responses are immutable only under their own fingerprint; the bare
// URL serves the same bytes.
func TestServerServesModulesUnderTheirFingerprints(t *testing.T) {
	h := newTestServer(t)
	shell := doReq(t, h, http.MethodGet, "/", nil).Body.String()
	m := regexp.MustCompile(`/js/app\.js\?v=([0-9a-f]{10})"`).FindStringSubmatch(shell)
	if m == nil {
		t.Fatal("the shell does not load a fingerprinted app.js")
	}
	worker := doReq(t, h, http.MethodGet, "/sw.js", nil).Body.String()
	if !regexp.MustCompile(`["']/js/app\.js\?v=` + m[1] + `["']`).MatchString(worker) {
		t.Fatal("the worker does not precache the shell's exact app.js")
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
	// A fingerprint of other bytes (a tab still on the previous release, or the
	// one a rollback returns to) never gets this build's bytes: a cache ignoring
	// Cache-Control would keep them under that URL. It gets a 404, not to be
	// stored. A module and the stylesheet, served from memory and from disk.
	for _, ref := range []string{"/js/app.js", "/css/style.css"} {
		cur := regexp.MustCompile(regexp.QuoteMeta(ref) + `\?v=([0-9a-f]{10})"`).FindStringSubmatch(shell)
		if cur == nil {
			t.Fatalf("the shell does not load a fingerprinted %s", ref)
		}
		current := doReq(t, h, http.MethodGet, ref+"?v="+cur[1], nil)
		if cc := current.Header().Get("Cache-Control"); current.Code != http.StatusOK || !strings.Contains(cc, "immutable") {
			t.Errorf("%s?v=%s, the current fingerprint: status %d, Cache-Control %q, want 200 and immutable", ref, cur[1], current.Code, cc)
		}
		stale := doReq(t, h, http.MethodGet, ref+"?v=0123456789", nil)
		if cc := stale.Header().Get("Cache-Control"); stale.Code != http.StatusNotFound || cc != "no-store" {
			t.Errorf("%s with a stale ?v=: status %d, Cache-Control %q, want 404 and no-store", ref, stale.Code, cc)
		}
		if body := current.Body.String(); len(body) < 64 || strings.Contains(stale.Body.String(), body[:64]) {
			t.Errorf("%s with a stale ?v= served the asset's bytes", ref)
		}
	}
	loaderURL := regexp.MustCompile(`["']\./route-modules\.js\?v=([0-9a-f]{10})["']`).FindStringSubmatch(app.Body.String())
	if loaderURL == nil {
		t.Fatal("app.js has no fingerprinted route loaders")
	}
	loaders := doReq(t, h, http.MethodGet, "/js/route-modules.js?v="+loaderURL[1], nil)
	if loaders.Code != http.StatusOK || contentHash(loaders.Body.Bytes()) != loaderURL[1] {
		t.Fatal("incorrect route loader fingerprint")
	}
	rc := regexp.MustCompile(`["']\./revenue-chart\.js\?v=([0-9a-f]{10})["']`).FindStringSubmatch(loaders.Body.String())
	if rc == nil {
		t.Fatal("app.js does not import the revenue chart by a fingerprinted URL")
	}
	if !regexp.MustCompile(`["']/js/revenue-chart\.js\?v=` + rc[1] + `["']`).MatchString(worker) {
		t.Fatal("the offline shell is missing the imported chart's exact URL")
	}
	chart := doReq(t, h, http.MethodGet, "/js/revenue-chart.js?v="+rc[1], nil)
	if chart.Code != http.StatusOK || contentHash(chart.Body.Bytes()) != rc[1] ||
		!strings.Contains(chart.Body.String(), "export function createRevenueChart") {
		t.Fatalf("revenue-chart.js?v=%s: status %d, served hash %s", rc[1], chart.Code, contentHash(chart.Body.Bytes()))
	}
}
