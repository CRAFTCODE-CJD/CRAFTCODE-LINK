package main

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestWindowsSubscriptionRegistersAndReleasesWithoutChangingRoutes(t *testing.T) {
	h := newRouteHints()
	stop, err := subscribe(h)
	if err != nil {
		t.Skip("Windows route notification API is unavailable")
	}
	// This exercises the real read-only registration and release only. It
	// must not require changing any VPN, adapter, route or firewall rules.
	stop()
}

func TestObserverChild(t *testing.T) {
	if os.Getenv("LINK_ROUTE_WATCH_QA_CHILD") != "1" {
		return
	}
	if err := run(); err != nil {
		os.Exit(1)
	}
	os.Exit(0)
}

func TestNativeWatcherHandshakeAndParentEOF(t *testing.T) {
	// An unsupported Windows host may still use ordinary interface polling.
	// On hosts with the API, verify the real anonymous child pipe lifecycle.
	stop, err := subscribe(newRouteHints())
	if err != nil {
		t.Skip("Windows route notification API is unavailable")
	}
	stop()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestObserverChild$")
	cmd.Env = append(os.Environ(), "LINK_ROUTE_WATCH_QA_CHILD=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	header, readErr := bufio.NewReaderSize(stdout, 16).ReadSlice('\n')
	closeErr := stdin.Close()
	waitErr := cmd.Wait()
	if readErr != nil || string(header) != "CCROUTE1\n" || closeErr != nil || waitErr != nil {
		t.Fatalf("native subscriber did not establish and release its pipe: ready=%v, read=%v, close=%v, wait=%v", string(header) == "CCROUTE1\n", readErr, closeErr, waitErr)
	}
}
