package handlers

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// A 500 without its cause leaves nothing to look for in the log. Handlers answer it through
// serverError; a helper that has only the context notes the cause itself, one line above.
func TestServerErrorsCarryTheirCause(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("no source files: %v", err)
	}
	bare := regexp.MustCompile(`writeError\(\w+, http\.StatusInternalServerError`)
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		src, err := os.ReadFile(file) // #nosec G304 -- the package's own source files
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(string(src), "\n")
		for i, line := range lines {
			if bare.MatchString(line) && (i == 0 || !strings.Contains(lines[i-1], "auth.SetRequestError(")) {
				t.Errorf("%s:%d answers 500 without its cause; use serverError", file, i+1)
			}
		}
	}
}
