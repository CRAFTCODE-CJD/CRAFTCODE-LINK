//go:build amd64

package main

import (
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestXboxSetupRequiresExplicitGrant(t *testing.T) {
	const grant = `{"mode":"pad","slot":4,"confirm":true,"virtualXbox":true}` + "\n"
	const probe = `{"mode":"xbox-check","slot":1}` + "\n"
	for _, line := range []string{grant, probe} {
		parsed, ok := parseSetup([]byte(line))
		if !ok || parsed.VirtualXbox != (line == grant) {
			t.Fatalf("invalid parse %v", parsed)
		}
	}
	for _, line := range []string{
		`{"mode":"pad","slot":2,"confirm":true}`,
		`{"mode":"pad","slot":2,"virtualXbox":true}`,
		`{"mode":"pad","slot":2,"virtualXbox":false,"confirm":true}`,
		`{"mode":"pad","slot":2,"VirtualXbox":true,"confirm":true}`,
		`{"mode":"pad","slot":2,"virtualXbox":true,"confirm":null}`,
		`{"mode":"pad","slot":2,"confirm":false,"confirm":true,"virtualXbox":true}`,
		`{"mode":"pad","slot":2,"confirm":true,"virtualXbox":true,"text":false}`,
		`{"mode":"xbox-check","slot":1,"confirm":false}`,
		`{"mode":"seats","slot":1,"virtualXbox":false}`,
		strings.Replace(grant, "true", "false", 1),
		strings.Replace(grant, "4", "5", 1),
		strings.Replace(grant, "pad", "actions", 1),
		strings.Replace(grant, "}", `,"unusedFlag":true}`, 1),
		strings.Replace(probe, "}", `,"virtualXbox":true}`, 1),
		strings.Replace(probe, "1", "2", 1),
		strings.Repeat(" ", 81-len(grant)) + grant,
	} {
		if _, ok := parseSetup([]byte(line)); ok {
			t.Errorf("accepted %q", line)
		}
	}
}

// No real driver, game window or controller is required for these tests.
type testBus struct {
	mask        uint8
	serial, idx uint32
	calls       []string
	states      []gamepad
	fault       string
	live        bool
}

func newTestBus() *testBus { return &testBus{mask: 14, idx: 2, live: true} }
func (b *testBus) record(action string) bool {
	b.calls = append(b.calls, action)
	return b.fault != action
}
func (b *testBus) active() bool            { return b.live }
func (b *testBus) open() (xboxBus, string) { return b, "" }
func (b *testBus) free() (uint8, bool)     { return b.mask, b.record("free") }
func (b *testBus) close() bool             { return b.record("close") }
func (b *testBus) plug(serial uint32, active func() bool) (bool, bool) {
	if !active() {
		return false, true
	}
	if !b.record(fmt.Sprintf("plug%d", serial)) {
		return false, true
	}
	if serial == 1 {
		return false, false
	} // owned by a different client
	b.serial = serial
	return true, false
}
func (b *testBus) waitReady(serial uint32, active func() bool) bool {
	b.mask &^= 1 << b.idx
	if b.fault == "hotplug" {
		b.mask &^= 1 << 1
	}
	return active() && serial == b.serial && b.record("wait")
}
func (b *testBus) userIndex(serial uint32) (uint32, bool) {
	return b.idx, serial == b.serial && b.record("index")
}
func (b *testBus) submit(serial uint32, pad gamepad) bool {
	b.states = append(b.states, pad)
	if b.fault == "blur" || b.fault == "blur-press" && pad != (gamepad{}) {
		b.live = false
	}
	return serial == b.serial && b.record("submit")
}
func (b *testBus) unplug(serial uint32) bool {
	b.mask |= 1 << b.idx
	return serial == b.serial && b.record(fmt.Sprintf("unplug%d", serial))
}
func (b *testBus) log() string { return strings.Join(b.calls, ",") }

func TestXboxProbeDoesNotAttach(t *testing.T) {
	b := newTestBus()
	if got := xboxCheck(b.open); got != "xbox-ready 14" || b.log() != "free,close" {
		t.Fatal(got, b.log())
	}
	for _, failure := range []string{xboxMissing, xboxUntrusted, xboxUnavailable, "unsupported"} {
		open := func() (xboxBus, string) { return nil, failure }
		if xboxCheck(open) != failure {
			t.Fatal(failure)
		}
		if p, reason := openXbox(2, b.active, open); p != nil || reason != failure {
			t.Fatal(reason)
		}
	}
	b = newTestBus()
	if p, _ := openXbox(5, b.active, b.open); p != nil || b.log() != "" {
		t.Fatal(b.log())
	}
	b.live = false
	if p, _ := openXbox(2, b.active, b.open); p != nil || b.log() != "" {
		t.Fatal(b.log())
	}
	b.live = true
	b.mask = 0
	if p, _ := openXbox(2, b.active, b.open); p != nil || b.log() != "free,close" {
		t.Fatal(b.log())
	}
}

func TestXboxOnlyOwnTargetNeutralOnFocusLoss(t *testing.T) {
	b := newTestBus()
	p, status := openXbox(2, b.active, b.open)
	if p == nil || status != "" || p.index != 2 || p.serial != 2 || b.log() != "free,plug1,plug2,wait,index,free,submit" || b.states[0] != (gamepad{}) {
		t.Fatal(status, b.log())
	}
	frame := []int{65535, 1, 2, -3, -4, 128, 255}
	if p.apply(frame) || p.apply([]int{64, 0, 0, 0, 0, 0, 0}) || p.apply([]int{0, 0, 0, 0, 0, 0, 1}) || len(b.states) != 1 {
		t.Fatal("first report was not neutral")
	}
	if !p.apply(make([]int, 7)) || !p.apply(frame) || b.states[2] != (gamepad{0xf3ff, 128, 255, 1, -2, -3, 4}) {
		t.Fatal(b.states)
	}
	msg := xboxReport(p.serial, b.states[2])
	if hex.EncodeToString(msg[:]) != "1400000002000000fff380ff0100fefffdff0400" {
		t.Fatalf("invalid report %x", msg)
	}
	if p.apply(frame[:6]) || p.apply([]int{65536, 0, 0, 0, 0, 0, 0}) {
		t.Fatal("malformed frame")
	}
	b.idx = 1
	if p.apply(frame) {
		t.Fatal("index changed")
	}
	b.idx = 2
	b.live = false
	if p.apply(frame) || len(b.states) != 3 {
		t.Fatal("foreground lost")
	}
	if releaseStatus(p) != "neutral" || !strings.HasSuffix(b.log(), "submit,index,unplug2,close,free") || b.states[3] != (gamepad{}) {
		t.Fatal(b.log())
	}
	before := b.log()
	b.live = true
	if p.apply(frame) || !p.release() || b.log() != before {
		t.Fatal("reactivated a closed lease")
	}
}

func TestXboxUncertainStartupDoesNotPermitAnotherGrant(t *testing.T) {
	for _, fault := range []string{"plug2", "wait", "submit", "occupied"} {
		b := newTestBus()
		b.fault = fault
		if fault == "occupied" {
			b.idx = 0
		}
		p, reason := openXbox(2, b.active, b.open)
		if p != nil || reason != "unreleased\n"+xboxUnavailable || !strings.HasSuffix(b.log(), "close") {
			t.Fatal(fault, reason, b.log())
		}
		if fault != "plug2" && !strings.Contains(b.log(), "unplug2,close") {
			t.Fatal(b.log())
		}
	}
	b := newTestBus()
	b.fault = "blur"
	if p, reason := openXbox(2, b.active, b.open); p != nil || reason != "focus" || !strings.HasSuffix(b.log(), "submit,index,unplug2,close,free") {
		t.Fatal(reason, b.log())
	}
}

func TestXboxAlwaysCloseEvenIfReleaseFails(t *testing.T) {
	for _, fault := range []string{"submit", "index", "moved", "unplug2", "close", "free"} {
		b := newTestBus()
		p, status := openXbox(2, b.active, b.open)
		if p == nil {
			t.Fatal(status)
		}
		b.fault = fault
		if fault == "moved" {
			b.idx = 1
		}
		if p.release() || p.release() || !strings.Contains(b.log(), "submit,index,unplug2,close") {
			t.Fatal(fault, b.log())
		}
	}
	b := winXboxBus{serial: 2}
	if b.unplug(0) || b.unplug(1) || b.serial != 2 {
		t.Fatal("foreign or wildcard unplug")
	}
}

func TestXboxDriverTrust(t *testing.T) {
	const system = `C:\Windows\System32`
	for _, path := range []string{`system32\drivers\ViGEmBus.sys`, `\SystemRoot\System32\drivers\ViGEmBus.sys`, system + `\drivers\ViGEmBus.sys`} {
		if !xboxSystemImage(system, path) {
			t.Fatal(path)
		}
	}
	for _, path := range []string{`C:\Temp\ViGEmBus.sys`, `%TEMP%\ViGEmBus.sys`, `\SystemRoot\System32\drivers\other.sys`, system + `\..\drivers\ViGEmBus.sys`} {
		if xboxSystemImage(system, path) {
			t.Fatal(path)
		}
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "drivers"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "drivers", "ViGEmBus.sys"), []byte("not the pinned image"), 0600); err != nil {
		t.Fatal(err)
	}
	if image := trustedXboxDriver(dir); image != nil {
		image.Close()
		t.Fatal("accepted a different driver image")
	}
	if err := os.Remove(filepath.Join(dir, "drivers", "ViGEmBus.sys")); err != nil {
		t.Fatal("untrusted image handle leaked")
	}
}

func TestXboxRealIndexAndOtherDevicesSurvive(t *testing.T) {
	// No physical devices touched. Each possible Windows index may differ
	// from the accepted seat in LINK. Other occupied positions stay put.
	for i := uint32(0); i < 4; i++ {
		b := newTestBus()
		b.idx, b.mask = i, 1<<i
		p, reason := openXbox(4-int(i), b.active, b.open)
		if p == nil || reason != "" || p.index != i || b.mask != 0 || !p.apply(make([]int, 7)) {
			t.Fatal("index not recognized", i, reason)
		}
		for n := 0; n < 1800; n++ {
			if !p.apply([]int{1 << (n % 16), n, -n, n, -n, n % 256, (n + 128) % 256}) {
				t.Fatal("report dropped", i, n)
			}
		}
		b.live = false
		if p.apply(make([]int, 7)) || !p.release() || b.mask != 1<<i || len(b.states) != 1803 || b.states[len(b.states)-1] != (gamepad{}) {
			t.Fatal("invalid detach", i)
		}
	}
}

func TestXboxHotplugDuringAttachOrBlurDuringWrite(t *testing.T) {
	b := newTestBus()
	b.fault = "hotplug"
	if p, reason := openXbox(2, b.active, b.open); p != nil || reason != xboxUnavailable || b.mask != 12 || len(b.states) != 1 || b.states[0] != (gamepad{}) {
		t.Fatal("other connected controller was missed", reason, b.mask, b.log())
	}
	b = newTestBus()
	p, _ := openXbox(2, b.active, b.open)
	if p == nil || !p.apply(make([]int, 7)) {
		t.Fatal("grant")
	}
	b.fault = "blur"
	if p.apply([]int{1, 0, 0, 0, 0, 0, 0}) || !p.release() || b.states[len(b.states)-1] != (gamepad{}) {
		t.Fatal("missed loss of foreground")
	}
}

func TestXboxStreamReleasesEvenWhenPipeFails(t *testing.T) {
	setup := inputSetup{Mode: "pad", Slot: 2, VirtualXbox: true, Confirm: true}
	for _, step := range []struct {
		fault string
		want  string
	}{
		{"EOF", "neutral\nclosed"}, {"broken-receipt", "neutral\nclosed"}, {"malformed", "neutral\ninput"},
		{"blur-press", "neutral\nfocus"}, {"missing-heartbeat", "neutral\ntimeout"},
		{"unplug2", "unreleased\nclosed"},
	} {
		t.Run(step.fault, func(t *testing.T) {
			b := newTestBus()
			p, status := openXbox(setup.Slot, b.active, b.open)
			if p == nil || status != "" {
				t.Fatal(status)
			}
			b.fault = step.fault
			frames := make(chan []int, 3)
			lost := make(chan struct{})
			tick := time.NewTicker(10 * time.Millisecond)
			defer tick.Stop()
			var ready strings.Builder
			pipe := inputPipe{frames: frames, lost: lost, tick: tick.C, out: &ready}
			switch step.fault {
			case "EOF", "unplug2":
				close(lost)
			case "broken-receipt":
				r, w := io.Pipe()
				r.Close()
				defer w.Close()
				pipe.out = w
			default:
				frames <- make([]int, 7)
				frames <- []int{1, 123, 123, 123, 123, 0, 0}
				if step.fault == "malformed" {
					frames <- []int{4096, 1, 0, 0}
				}
			}
			reason := setup.stream(pipe, p, "ready xbox 2", b.active)
			if reason != step.want || p.bus != nil || b.states[len(b.states)-1] != (gamepad{}) || !strings.Contains(b.log(), "unplug2,close") {
				t.Fatal(reason, b.log())
			}
			if step.fault != "broken-receipt" && ready.String() != "ready xbox 2\n" {
				t.Fatal("wrong readiness receipt")
			}
		})
	}
}
