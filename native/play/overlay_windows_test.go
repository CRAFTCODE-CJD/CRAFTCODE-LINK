package main

import "testing"

func TestOverlayHelperAcceptsOnlyOverlayMode(t *testing.T) {
	if config, ok := parseSetup([]byte("{\"mode\":\"overlay\"}")); !ok || config.mode != "overlay" {
		t.Fatal("overlay mode must be accepted")
	}
	for _, line := range []string{
		`{"mode":"actions"}`,
		`{"mode":"pointer"}`,
		`{"mode":"both"}`,
		`{"mode":"pad"}`,
		`{"mode":"seats"}`,
		`{"mode":"release"}`,
		`{"mode":"overlay","slot":1}`,
		`{"mode":"overlay","held":1}`,
		`{"mode":"overlay","mode":"pad"}`,
		`{"Mode":"overlay"}`,
		`{"mode":"overlay"} trailing`,
		`{}`,
		`[]`,
		`not-json`,
	} {
		if _, ok := parseSetup([]byte(line)); ok {
			t.Fatalf("legacy or malformed setup accepted: %s", line)
		}
	}
}
