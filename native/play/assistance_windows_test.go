package main

import (
	"golang.org/x/sys/windows"
	"os"

	"testing"
)

func TestAssistanceFixedOperation(t *testing.T) {
	const dir = "C:\\Windows\\System32"
	const root = "C:\\Windows"
	const path = dir + "\\msra.exe"
	ok := func() bool { return true }
	blocked := func() bool { return false }
	for _, tc := range []struct {
		name      string
		args      []string
		dir, root string
		allow     func() bool
		trusted   bool
		launch    error
		want      string
		opens     int
	}{
		{"probe only", []string{"--assistance-check"}, dir, root, ok, true, nil, "available", 0},
		{"explicit open", []string{"--assistance-open"}, dir, root, ok, true, nil, "opened", 1},
		{"never elevate", []string{"--assistance-open"}, dir, root, ok, true, windows.ERROR_ELEVATION_REQUIRED, "manual", 1},
		{"never retry", []string{"--assistance-open"}, dir, root, ok, true, windows.ERROR_ACCESS_DENIED, "unavailable", 1},
		{"unexpected user", []string{"--assistance-open"}, dir, root, blocked, true, nil, "unavailable", 0},
		{"signature rejected", []string{"--assistance-open"}, dir, root, ok, false, nil, "unavailable", 0},
		{"invalid query", []string{"--assistance-check", "file"}, dir, root, ok, true, nil, "unavailable", 0},
		{"absent", nil, dir, root, ok, true, nil, "unavailable", 0},
		{"arbitrary args", []string{"--assistance-open", "anything"}, dir, root, ok, true, nil, "unavailable", 0},
		{"unknown", []string{"--open"}, dir, root, ok, true, nil, "unavailable", 0},
		{"redirected", []string{"--assistance-open"}, root + "\\other", root, ok, true, nil, "unavailable", 0},
		{"unc", []string{"--assistance-open"}, "\\\\server\\root\\System32", "\\\\server\\root", ok, true, nil, "unavailable", 0},
		{"relative", []string{"--assistance-open"}, "Windows\\System32", "Windows", ok, true, nil, "unavailable", 0},
		{"unclean", []string{"--assistance-open"}, dir, root + "\\sub\\..", ok, true, nil, "unavailable", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			locked, started := false, 0
			got := assistanceLocal(tc.args, tc.dir, tc.root, tc.allow, func(p string) func() {
				if p != path {
					t.Fatal("unexpected target")
				}
				if !tc.trusted {
					return nil
				}
				locked = true
				return func() { locked = false }
			}, func(p string) error {
				if p != path || !locked {
					t.Fatal("unexpected or unverified target")
				}
				started++
				return tc.launch
			})
			if locked || got != tc.want || started != tc.opens {
				t.Fatal(got, locked, started)
			}
		})
	}
}

// This smoke test is a read-only probe. It never opens the assistance UI.
func TestAssistanceReadOnlyProbe(t *testing.T) {
	if os.Getenv("LINK_TEST_ASSISTANCE_CHECK") != "1" {
		t.Skip("opt-in read-only system component check")
	}
	result := assistanceCommand([]string{"--assistance-check"})
	t.Log("Windows assistance:", result)
	if result != "available" {
		t.Fatal("expected a signed, installed system component for this opt-in test")
	}
}
