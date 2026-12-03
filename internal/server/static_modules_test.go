package server

import (
	"io/fs"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/preining/parkrr/web"
)

// unversionedImport finds a relative module specifier without a ?v= fingerprint.
var unversionedImport = regexp.MustCompile(`["']\./[A-Za-z0-9_.-]+\.js["']`)

// versionedImport captures a fingerprinted relative specifier and its hash.
var versionedImport = regexp.MustCompile(`["']\./([A-Za-z0-9_.-]+\.js)\?v=([0-9a-f]{10})["']`)

func TestFingerprintModulesRewritesEveryImportForm(t *testing.T) {
	leaf := "export const x = 1;\n"
	fsys := fstest.MapFS{
		"js/leaf.js":   {Data: []byte(leaf)},
		"js/lib.js":    {Data: []byte("import { x } from './leaf.js';\nexport const y = x;\n")},
		"js/app.js":    {Data: []byte(`import{y as a}from"./lib.js";import './leaf.js';export * from "./leaf.js";const m = import('./lib.js');const s = "/js/leaf.js";` + "\n")},
		"js/notes.txt": {Data: []byte("from './leaf.js'")},
		"js/sub/x.js":  {Data: []byte("export {};\n")},
	}
	served, err := fingerprintModules(fsys, "js")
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
	app := string(served["js/app.js"])
	for _, want := range []string{
		`from"./lib.js?v=` + libV + `"`,      // minified static import
		`import './leaf.js?v=` + leafV + `'`, // side-effect import
		`from "./leaf.js?v=` + leafV + `"`,   // re-export
		`import('./lib.js?v=` + libV + `')`,  // dynamic import
		`const s = "/js/leaf.js";`,           // an absolute path is no import
	} {
		if !strings.Contains(app, want) {
			t.Errorf("app.js lacks %s:\n%s", want, app)
		}
	}
	if left := unversionedImport.FindAllString(app, -1); left != nil {
		t.Errorf("unversioned imports left: %v", left)
	}

	// A change to the leaf reaches app.js through lib.js, although app.js's own
	// source and its direct import of lib.js did not change.
	fsys["js/leaf.js"] = &fstest.MapFile{Data: []byte("export const x = 2;\n")}
	again, err := fingerprintModules(fsys, "js")
	if err != nil {
		t.Fatal(err)
	}
	if contentHash(again["js/lib.js"]) == libV || contentHash(again["js/app.js"]) == contentHash(served["js/app.js"]) {
		t.Fatal("a changed leaf module must change the fingerprints of its importers up to app.js")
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
		if _, err := fingerprintModules(fsys, "js"); err == nil {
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
	served, err := fingerprintModules(fsys, "js")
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
	served, err := fingerprintModules(staticFS, "js")
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range served {
		if left := unversionedImport.FindAllString(string(body), -1); left != nil {
			t.Errorf("%s imports by bare URL: %v", name, left)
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
