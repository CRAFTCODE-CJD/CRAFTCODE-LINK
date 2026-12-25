package main

import "testing"

func TestLifecyclePreservesIdentityAcrossNeutral(t *testing.T) {
	backend := &MockBackend{}
	sup := NewSupervisor(backend)
	id, err := sup.Ensure(2)
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Apply(2, Report{Buttons: 0x1000, LX: 10}); err != nil {
		t.Fatal(err)
	}
	if got := backend.devices[0]; got.reports != 1 || got.last == nil {
		t.Fatalf("report not applied: %+v", got)
	}
	if err := sup.Neutralize(2, "HOST_FOCUS_LOST"); err != nil {
		t.Fatal(err)
	}
	if got := backend.devices[0]; got.neutral != 2 || got.last != nil || got.destroy != 0 {
		t.Fatalf("neutral must clear input and keep device: %+v", got)
	}
	id2, err := sup.Ensure(2)
	if err != nil || id2 != id || len(backend.devices) != 1 {
		t.Fatalf("same-type ensure must reuse device: %q %q %v", id, id2, err)
	}
	if err := sup.Apply(2, Report{LX: -10, RY: -32768}); err != ErrInvalid {
		t.Fatalf("out-of-range report must be rejected: %v", err)
	}
	if err := sup.Destroy(2); err != nil {
		t.Fatal(err)
	}
	if backend.devices[0].destroy != 1 {
		t.Fatal("destroy not forwarded")
	}
	if _, err := sup.Ensure(2); err != nil {
		t.Fatal(err)
	}
}

func TestEmergencyNeutralizesBeforeDestroyAndIsIdempotent(t *testing.T) {
	backend := &MockBackend{}
	sup := NewSupervisor(backend)
	for _, slot := range []int{1, 2, 3} {
		if _, err := sup.Ensure(slot); err != nil {
			t.Fatal(err)
		}
		if err := sup.Apply(slot, Report{Buttons: 1}); err != nil {
			t.Fatal(err)
		}
	}
	sup.Emergency("EMERGENCY_STOP")
	for _, d := range backend.devices {
		if d.destroy != 1 || d.neutral < 2 || d.last != nil {
			t.Fatalf("device not neutralized and destroyed once: %+v", d)
		}
	}
	sup.Emergency("EMERGENCY_STOP")
	for _, d := range backend.devices {
		if d.destroy != 1 {
			t.Fatalf("emergency not idempotent: %+v", d)
		}
	}
	oldIdentity := backend.devices[0].id
	fresh, err := sup.Ensure(1)
	if err != nil {
		t.Fatalf("slot should be reusable after emergency: %v", err)
	}
	if fresh == oldIdentity {
		t.Fatal("emergency must remove old device identity before a new allocation")
	}
}

func TestUnavailableBackendFailsClosed(t *testing.T) {
	sup := NewSupervisor(nil)
	if _, err := sup.Ensure(1); err != ErrNoBackend {
		t.Fatalf("expected ErrNoBackend, got %v", err)
	}
	backend := &MockBackend{FailOpen: ErrNoBackend}
	sup = NewSupervisor(backend)
	if _, err := sup.Ensure(1); err != ErrNoBackend {
		t.Fatalf("expected open failure, got %v", err)
	}
	if len(sup.slots) != 0 {
		t.Fatal("failed open must not leave a slot")
	}
}
