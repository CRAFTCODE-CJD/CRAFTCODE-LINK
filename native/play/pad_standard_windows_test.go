//go:build !amd64

package main

import "testing"

func TestOtherArchitecturesRejectXInput(t *testing.T) {
	for _, line := range []string{
		`{"mode":"pad","slot":2,"confirm":true}`,
		`{"mode":"xbox-check","slot":1}`,
		`{"mode":"pad","slot":2,"confirm":true,"virtualXbox":true}`,
		`{"mode":"pad","slot":2,"confirm":true,"VirtualXbox":false}`,
		`{"mode":"pad","slot":2,"confirm":true,"unknownOption":true}`,
		`{"mode":"seats","slot":1,"virtualXbox":true}`,
		`{"mode":"pad","slot":2} {"mode":"xbox-check","slot":1}`,
	} {
		if _, ok := parseSetup([]byte(line + "\n")); ok {
			t.Errorf("accepted %s", line)
		}
	}
	for _, line := range []string{
		`{"mode":"seats","slot":1}`,
		`{"mode":"overlay","slot":1}`,
		`{"mode":"release","slot":1,"held":1}`,
		`{"mode":"both","slot":1,"confirm":true}`,
	} {
		if setup, ok := parseSetup([]byte(line + "\n")); !ok || setup.extraProbe() != nil {
			t.Errorf("incorrect handling %s", line)
		}
	}
}
