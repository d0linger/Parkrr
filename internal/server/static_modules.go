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
)

// moduleImport matches a relative ES-module specifier in a static import or
// re-export ("from './api.js'", minified `from"./api.js"`), a side-effect import
// ("import './x.js'") or a dynamic import ("import('./x.js')"). The SPA's modules
// import only siblings in the same directory; a specifier that already carries a
// query string does not match.
var moduleImport = regexp.MustCompile(`(\bfrom\s*|\bimport\s*\(?\s*)(["'])\./([A-Za-z0-9_.-]+\.js)(["'])`)

// moduleDir is the directory of the SPA's JS files inside the static FS.
const moduleDir = "js"

// fingerprintModules returns every JS file in moduleDir, keyed by its path in fsys,
// as it is served: each relative
// module import points at a versioned URL ("./api.js" -> "./api.js?v=<hash>").
//
// index.html already fingerprints app.js and style.css, but the modules app.js
// imports were loaded by their bare URL. A cache that kept one of them across a
// deploy (the browser's, or a reverse proxy's such as Nginx Proxy Manager's
// "Cache Assets", which ignores Cache-Control) then handed the new app.js an old
// module: the old line chart drawn with the new stylesheet.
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
		for _, m := range moduleImport.FindAllSubmatch(src, -1) {
			if !bytes.Equal(m[2], m[4]) {
				continue
			}
			dep := string(m[3])
			if _, ok := raw[dep]; !ok {
				return fmt.Errorf("static modules: %s imports ./%s, which is not in %s", name, dep, dir)
			}
			if err := visit(dep, append(append([]string(nil), chain...), name)); err != nil {
				return err
			}
		}
		served[path.Join(dir, name)] = moduleImport.ReplaceAllFunc(src, func(match []byte) []byte {
			m := moduleImport.FindSubmatch(match)
			if !bytes.Equal(m[2], m[4]) {
				return match
			}
			dep := string(m[3])
			var out []byte
			out = append(out, m[1]...)
			out = append(out, m[2]...)
			out = append(out, "./"+dep+"?v="+contentHash(served[path.Join(dir, dep)])...)
			return append(out, m[4]...)
		})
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
