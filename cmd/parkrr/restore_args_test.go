package main

import "testing"

func TestParseRestoreArgs(t *testing.T) {
	for _, tc := range []struct {
		args  []string
		file  string
		force bool
		ok    bool
	}{
		{[]string{"a.dump.enc"}, "a.dump.enc", false, true},
		{[]string{"a.dump.enc", "--force"}, "a.dump.enc", true, true},
		{[]string{"--force", "a.dump.enc"}, "a.dump.enc", true, true},
		{nil, "", false, false},
		{[]string{"--force"}, "", true, false},
		{[]string{"a.dump.enc", "--forse"}, "", false, false},
		{[]string{"a.dump.enc", "b.dump.enc"}, "", false, false},
	} {
		file, force, ok := parseRestoreArgs(tc.args)
		if ok != tc.ok || ok && (file != tc.file || force != tc.force) {
			t.Errorf("%v: %q %v %v", tc.args, file, force, ok)
		}
	}
}
