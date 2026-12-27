package main

import "testing"

func TestNeutralRequiresEveryRelease(t *testing.T) {
	if releaseStatus(&turn{}) != "neutral" {
		t.Fatal("empty turn should already be neutral")
	}
	// No valid owner or handle. Failed releases must preserve the entire mask.
	active := &turn{held: 17}
	if releaseStatus(active) != "unreleased" || active.held != 17 {
		t.Fatal("missing window acknowledged pending key-up or click")
	}
}
