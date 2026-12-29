package handlers

import "testing"

// The trail compares numbers by their exact value.

func TestGeometryAuditExactNumbers(t *testing.T) {
	for _, c := range []struct {
		a, b string
		same bool
	}{
		{`{"x":9007199254740992}`, `{"x":9007199254740993}`, false},
		{`{"x":2}`, `{"x":2.0}`, true},
		{`{"x":0.1}`, `{"x":1e-1}`, true},
		{`{"x":"2"}`, `{"x":2}`, false},
		{`{"x":1} {"x":1}`, `{"x":1}`, false},
	} {
		before, after := geometryAudit([]byte(c.a), []byte(c.b))
		if (before == after) != c.same {
			t.Errorf("%s → %s: %q / %q, same=%v", c.a, c.b, before, after, c.same)
		}
	}
}
