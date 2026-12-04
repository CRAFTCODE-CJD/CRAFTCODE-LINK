package main

import (
	"bytes"
	"errors"
	"testing"
)

func TestRouteNotificationsAreOnlyABoundedHint(t *testing.T) {
	h := newRouteHints()
	var out bytes.Buffer
	// Initial/unknown notification kinds or absent rows are not changes.
	h.routeNotification(0, 0, 3)
	h.routeNotification(0, 123, 3)
	h.routeNotification(0, 123, 9)
	h.routeNotification(0, 0, 1)
	if err := h.flush(&out); err != nil || out.Len() != 0 {
		t.Fatalf("unexpected initial hint: %v", err)
	}
	// Callback row pointers are never dereferenced or exported. Thousands
	// of route changes cannot grow a queue or block the OS callback.
	for i := 1; i < 10000; i++ {
		h.routeNotification(0, uintptr(i), uintptr(i%3))
	}
	if len(h) != 1 || cap(h) != 1 {
		t.Fatalf("unbounded queue: %d/%d", len(h), cap(h))
	}
	if err := h.flush(&out); err != nil || out.String() != "C\n" {
		t.Fatalf("unexpected hint: %v, %q", err, out.String())
	}
	if err := h.flush(&out); err != nil || out.String() != "C\n" {
		t.Fatal("an idle interval must not emit a hint")
	}
	h.routeNotification(0, 999, 2)
	if err := h.flush(&out); err != nil || out.String() != "C\nC\n" {
		t.Fatal("later route changes must remain observable")
	}
}

type closedWriter struct{}

func (closedWriter) Write([]byte) (int, error) { return 0, errors.New("closed") }

func TestParentPipeFailureStopsDelivery(t *testing.T) {
	h := newRouteHints()
	h.notify()
	if err := h.flush(closedWriter{}); err == nil {
		t.Fatal("closed parent pipe must not keep servicing notifications")
	}
}
