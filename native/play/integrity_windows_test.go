package main

import (
	"os"
	"syscall"
	"testing"
)

func TestInputAccessChecksOnlyProvenIntegrityMismatch(t *testing.T) {
	const target syscall.Handle = 123
	for _, step := range []struct {
		local, game           uint32
		localKnown, gameKnown bool
		want                  string
	}{
		{8192, 8192, true, true, ""},
		{12288, 8192, true, true, ""},
		{8192, 12288, true, true, "privilege"},
		{4096, 8192, true, true, "privilege"},
		{8192, 12288, true, false, "unsupported"},
		{8192, 12288, false, true, "unsupported"},
	} {
		got := inputAccess(target, func(process syscall.Handle) (uint32, bool) {
			if process == target {
				return step.game, step.gameKnown
			}
			return step.local, step.localKnown
		})
		if got != step.want {
			t.Errorf("got %q, want %q", got, step.want)
		}
	}
}

func TestCurrentProcessIntegrityReadOnly(t *testing.T) {
	// Match the limited process handle granted by target.Select. The current
	// process is the only one queried in this test, so no UI or UAC is needed.
	const queryAndSynchronize = 0x1000 | 0x100000
	self, err := syscall.OpenProcess(queryAndSynchronize, false, uint32(os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(self)
	if got := inputAccess(self, integrityLevel); got != "" {
		t.Fatalf("same process reported %q", got)
	}
	if got := inputAccess(0, integrityLevel); got != "unsupported" {
		t.Fatalf("unknown process reported %q", got)
	}
}
