package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// moduleDir is the directory of the SPA's JS files inside the static FS.
const moduleDir = "js"

// jsSpaceClass is the inside of a regexp character class matching one
// JavaScript whitespace or line terminator, Unicode ones included (ECMAScript
// WhiteSpace and LineTerminator); Go's \s knows only the ASCII ones. jsSpace is
// the same set, byte-wise.
const jsSpaceClass = `\t\n\v\f\r\x{FEFF}\x{2028}\x{2029}\p{Zs}`

// importDecl matches one import or re-export declaration at the start of the
// remaining source, minified or not: import x from "./a.js", import {a as b}
// from './a.js', import * as n from "./a.js", import x, {a} from './a.js',
// import "./a.js", export * from './a.js', export {a} from "./a.js". The
// specifier is group 1 (double quotes) or group 2 (single quotes). Every \s
// below stands for any JavaScript whitespace (jsSpaceClass).
var importDecl = regexp.MustCompile(strings.ReplaceAll(
	`^(?:import\s*(?:[\w$]+\s*,?\s*)?(?:\*\s*as\s+[\w$]+|\{(?:[\w$,]|\s)*\})?\s*(?:from\s*)?|`+
		`export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{(?:[\w$,]|\s)*\})\s*from\s*)(?:"([^"\n\r]*)"|'([^'\n\r]*)')\s*;?`,
	`\s`, `[`+jsSpaceClass+`]`))

// lazyDecl recognizes the literal, zero-argument loaders at the head of
// route-modules.js. Other dynamic loads are rejected by the embedded asset test.
const lazySpecifier = `(\./[A-Za-z0-9_.-]+\.js(?:\?v=[0-9a-f]{10})?)`

var lazyDecl = regexp.MustCompile(`^export\s+const\s+[A-Za-z_$][\w$]*\s*=\s*\(\s*\)\s*=>\s*import\s*\(\s*(?:"` +
	lazySpecifier + `"|'` + lazySpecifier + `')\s*\)\s*;?`)

// siblingModule is a specifier fingerprintModules rewrites: a JS file in the same
// directory, without a query yet.
var siblingModule = regexp.MustCompile(`^\./[A-Za-z0-9_.-]+\.js$`)

// fingerprintModules returns every JS file in moduleDir, keyed by its path in
// fsys, as it is served: each module imports its siblings by a versioned URL
// ("./api.js" -> "./api.js?v=<hash>").
//
// index.html already fingerprints app.js and style.css, but the modules app.js
// imports were loaded by their bare URL. A cache that kept one of them across a
// deploy (the browser's, or a reverse proxy's such as Nginx Proxy Manager's
// "Cache Assets", which ignores Cache-Control) then handed the new app.js an old
// module: the old line chart drawn with the new stylesheet.
//
// Only the import and re-export declarations heading a module are read (see
// moduleImports), so comments and strings that merely look like imports never
// count. Literal route loader declarations are handled explicitly. Arbitrary
// dynamic imports require a JavaScript parser and remain unsupported: a test fails wherever the keyword import
// may start a load below a module's heading declarations, and on any sibling
// path left without a fingerprint.
//
// A module's hash is taken after its own imports are rewritten, so a change to
// any module changes the URL of every module importing it, up to app.js — and,
// through index.html, the URL of app.js itself.
func fingerprintModules(fsys fs.FS) (map[string][]byte, error) {
	dir := moduleDir
	entries, err := fs.ReadDir(fsys, dir)
	if err != nil {
		return nil, err
	}
	raw := map[string][]byte{}
	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".js") {
			continue
		}
		b, err := fs.ReadFile(fsys, path.Join(dir, e.Name()))
		if err != nil {
			return nil, err
		}
		raw[e.Name()] = b
		names = append(names, e.Name())
	}
	sort.Strings(names)

	served := make(map[string][]byte, len(raw))
	const visiting, done = 1, 2
	state := map[string]int{}
	var visit func(name string, chain []string) error
	visit = func(name string, chain []string) error {
		switch state[name] {
		case done:
			return nil
		case visiting:
			return fmt.Errorf("static modules: import cycle %s -> %s", strings.Join(chain, " -> "), name)
		}
		state[name] = visiting
		src := raw[name]
		var out []byte
		last := 0
		specs, _ := moduleImports(src)
		for _, spec := range specs {
			specifier := string(src[spec[0]:spec[1]])
			if !siblingModule.MatchString(specifier) {
				continue
			}
			dep := strings.TrimPrefix(specifier, "./")
			if _, ok := raw[dep]; !ok {
				return fmt.Errorf("static modules: %s imports %s, which is not in %s", name, specifier, dir)
			}
			if err := visit(dep, append(append([]string(nil), chain...), name)); err != nil {
				return err
			}
			out = append(out, src[last:spec[1]]...)
			out = append(out, "?v="+contentHash(served[path.Join(dir, dep)])...)
			last = spec[1]
		}
		served[path.Join(dir, name)] = append(out, src[last:]...)
		state[name] = done
		return nil
	}
	for _, name := range names {
		if err := visit(name, nil); err != nil {
			return nil, err
		}
	}
	return served, nil
}

// moduleImports returns the byte ranges of the specifiers in the import and
// re-export declarations that head src, with the whitespace and comments
// between them, and the position where that heading ends. It stops at the first
// other statement; ES modules declare their imports at the top, and esbuild
// keeps them there. A declaration further down is valid JavaScript but is not
// read; the test over the embedded files fails on it.
func moduleImports(src []byte) (specs [][2]int, end int) {
	pos := 0
	for {
		pos = skipTrivia(src, pos)
		m := importDecl.FindSubmatchIndex(src[pos:])
		if m == nil {
			m = lazyDecl.FindSubmatchIndex(src[pos:])
		}
		if m == nil {
			return specs, pos
		}
		start, end := m[2], m[3]
		if start < 0 {
			start, end = m[4], m[5]
		}
		specs = append(specs, [2]int{pos + start, pos + end})
		pos += m[1]
	}
}

// skipTrivia returns the position after the whitespace, line terminators and
// comments at pos, as JavaScript counts them (see jsSpace).
func skipTrivia(src []byte, pos int) int {
	for pos < len(src) {
		switch {
		case bytes.HasPrefix(src[pos:], []byte("//")):
			pos = lineEnd(src, pos)
		case bytes.HasPrefix(src[pos:], []byte("/*")):
			if i := bytes.Index(src[pos+2:], []byte("*/")); i >= 0 {
				pos += i + 4
			} else {
				return len(src)
			}
		default:
			n := jsSpace(src[pos:])
			if n == 0 {
				return pos
			}
			pos += n
		}
	}
	return pos
}

// jsSpace returns the byte length of the JavaScript whitespace or line
// terminator b starts with, or 0: tab, vertical tab, form feed, LF, CR, U+FEFF,
// U+2028, U+2029 and every Unicode space separator (Zs), the space included.
func jsSpace(b []byte) int {
	r, n := utf8.DecodeRune(b)
	switch r {
	case '\t', '\v', '\f', '\n', '\r', '\ufeff', '\u2028', '\u2029':
		return n
	}
	if unicode.Is(unicode.Zs, r) {
		return n
	}
	return 0
}

// lineEnd returns the position of the terminator ending the line at pos, as
// JavaScript counts them (\n, \r, U+2028, U+2029), or len(src). A // comment
// ends there; code after a U+2028 is no longer part of it.
func lineEnd(src []byte, pos int) int {
	for i := pos; i < len(src); i++ {
		switch {
		case src[i] == '\n' || src[i] == '\r':
			return i
		case src[i] == 0xE2 && i+2 < len(src) && src[i+1] == 0x80 && (src[i+2] == 0xA8 || src[i+2] == 0xA9):
			return i
		}
	}
	return len(src)
}

// assetVersions returns the ?v= fingerprint of every file in fsys as it is
// served: a JS module (in modules) after its imports are fingerprinted, any other
// file as stored. Only a request whose ?v= equals the file's fingerprint names
// these bytes and may be cached as immutable.
func assetVersions(fsys fs.FS, modules map[string][]byte) (map[string]string, error) {
	versions := map[string]string{}
	err := fs.WalkDir(fsys, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, ok := modules[name]
		if !ok {
			if b, err = fs.ReadFile(fsys, name); err != nil {
				return err
			}
		}
		versions[name] = contentHash(b)
		return nil
	})
	return versions, err
}

// fingerprintWorkerAssets makes precache URLs match the shell and its imports.
func fingerprintWorkerAssets(worker []byte, versions map[string]string) []byte {
	for name, version := range versions {
		if !strings.HasPrefix(name, "js/") && name != "css/style.css" {
			continue
		}
		// The release minifier can change the quotes around a precache URL.
		for _, quote := range []string{"'", `"`} {
			ref := quote + "/" + name
			worker = bytes.ReplaceAll(worker, []byte(ref+quote), []byte(ref+"?v="+version+quote))
		}
	}
	return worker
}

// contentHash is the short content hash used in ?v= fingerprints.
func contentHash(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])[:10]
}

// fingerprintRef appends content's hash to the quoted reference ref in html, as
// fingerprintAsset does for a file read from the embedded FS. Without content the
// reference stays as it is.
func fingerprintRef(html []byte, ref string, content []byte) []byte {
	if content == nil {
		return html
	}
	return bytes.ReplaceAll(html, []byte(ref+`"`), []byte(ref+`?v=`+contentHash(content)+`"`))
}
