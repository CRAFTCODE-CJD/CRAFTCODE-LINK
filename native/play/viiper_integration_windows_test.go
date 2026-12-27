//go:build amd64

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// Simulate the LINK input helper disappearing without running any defers.
// The test uses a real server with Windows device attachment disabled.
func TestViiperJobOwnerExit(t *testing.T) {
	if os.Getenv("LINK_TEST_VIIPER") != "1" {
		t.Skip("requires the pinned portable VIIPER image")
	}
	if path := os.Getenv("LINK_TEST_VIIPER_CHILD"); path != "" {
		file := pinComponent(path, viiperHash, viiperBytes)
		if file == nil {
			t.Fatal("untrusted image")
		}
		defer file.Close()
		system, err := windows.GetSystemDirectory()
		if err != nil {
			t.Fatal(err)
		}
		s, ok := startViiper(system, path, func() bool { return true }, false)
		if !ok {
			t.Fatal("server startup")
		}
		if !newViiperClient(s.address, s.secret).command(context.Background(), "bus/list", "{\"buses\":[]}\n", time.Second) {
			t.Fatal("API unreachable")
		}
		c, err := net.DialTimeout("tcp4", s.usb, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		c.Close()
		os.Stdout.WriteString(s.address + " " + s.usb)
		os.Exit(0)
	}
	data, err := os.ReadFile("../../out/viiper-src/viiper-amd64.exe")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "viiper.exe")
	if err := os.WriteFile(path, data, 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestViiperJobOwnerExit$")
	cmd.Env = append(os.Environ(), "LINK_TEST_VIIPER_CHILD="+path)
	out, err := cmd.CombinedOutput()
	addrs := strings.Fields(string(out))
	if err != nil || len(addrs) != 2 {
		t.Fatal("test helper failed", err, string(out))
	}
	for _, addr := range addrs {
		if !strings.HasPrefix(addr, "127.0.0.1:") {
			t.Fatal("non-local listener")
		}
		deadline := time.Now().Add(2 * time.Second)
		for {
			c, err := net.DialTimeout("tcp4", addr, 150*time.Millisecond)
			if err != nil {
				break
			}
			c.Close()
			if time.Now().After(deadline) {
				t.Fatal("listener survived loss of helper")
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	if keys, err := filepath.Glob(filepath.Join(dir, ".session-*", "VIIPER", "viiper.key.txt")); err != nil || len(keys) != 0 {
		t.Fatal("session credential persisted")
	}
}

// Test-only USB/IP peer in place of Windows' USB/IP driver. Never attach a
// controller to the OS or call XInput in this test. Each transfer is a single
// USB/IP CMD_SUBMIT on endpoint 1 of the newly created wired Xbox 360.
type testUSBPeer struct {
	net.Conn
	seq uint32
}

func testUSBImport(t *testing.T, address string) *testUSBPeer {
	t.Helper()
	c, err := net.DialTimeout("tcp4", address, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(4 * time.Second))
	var request [40]byte
	binary.BigEndian.PutUint32(request[:], 0x01118003)
	copy(request[8:], "1-1")
	if _, err := c.Write(request[:]); err != nil {
		t.Fatal(err)
	}
	var descriptor [320]byte
	if _, err := io.ReadFull(c, descriptor[:]); err != nil || binary.BigEndian.Uint64(descriptor[:8]) != 0x0111000300000000 ||
		binary.BigEndian.Uint32(descriptor[308:]) != 0x045e028e {
		t.Fatal("wrong controller description", err)
	}
	return &testUSBPeer{Conn: c}
}

func (c *testUSBPeer) transfer(t *testing.T, output []byte) [20]byte {
	t.Helper()
	c.seq++
	cmd := make([]byte, 48)
	be := binary.BigEndian
	be.PutUint32(cmd, 1)
	be.PutUint32(cmd[4:], c.seq)
	be.PutUint32(cmd[8:], 0x00010001)
	be.PutUint32(cmd[16:], 1)
	size := uint32(len(output))
	if output == nil {
		size = 20
		be.PutUint32(cmd[12:], 1)
	}
	be.PutUint32(cmd[24:], size)
	if _, err := c.Write(append(cmd, output...)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(c, cmd); err != nil || be.Uint32(cmd) != 3 || be.Uint32(cmd[4:]) != c.seq || be.Uint32(cmd[20:]) != 0 || be.Uint32(cmd[24:]) != size {
		t.Fatal("USB transfer failed", err)
	}
	var data [20]byte
	if output == nil {
		if _, err := io.ReadFull(c, data[:]); err != nil {
			t.Fatal(err)
		}
	}
	return data
}

// USB polling and the authenticated API run over independent connections.
func (c *testUSBPeer) expect(t *testing.T, want [20]byte) {
	t.Helper()
	until := time.Now().Add(150 * time.Millisecond)
	for {
		got := c.transfer(t, nil)
		if got == want {
			return
		}
		if time.Now().After(until) {
			t.Fatalf("USB state %x, expected %x", got, want)
		}
	}
}

func TestViiperStandaloneWithoutDriver(t *testing.T) {
	if os.Getenv("LINK_TEST_VIIPER") != "1" {
		t.Skip("set LINK_TEST_VIIPER=1 with the official portable v0.10.3 under out/viiper-src")
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		t.Fatal(err)
	}
	// Copy into an empty directory, then check the exact image before launch.
	data, err := os.ReadFile("../../out/viiper-src/viiper-amd64.exe")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "viiper.exe")
	if err := os.WriteFile(path, data, 0700); err != nil {
		t.Fatal(err)
	}
	file := pinComponent(path, viiperHash, viiperBytes)
	if file == nil {
		t.Fatal("untrusted VIIPER image")
	}
	defer file.Close()
	active := true
	status := func() bool { return active }
	session, ok := startViiper(system, path, status, false)
	if !ok {
		t.Fatal("server startup")
	}
	defer session.close()
	const empty = `{"buses":[]}` + "\n"
	ctx := context.Background()
	plain, err := net.DialTimeout("tcp4", session.address, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer plain.Close()
	plain.SetDeadline(time.Now().Add(time.Second))
	if _, err := plain.Write([]byte("bus/list\x00")); err != nil {
		t.Fatal(err)
	}
	denied, _ := io.ReadAll(io.LimitReader(plain, 512))
	if !bytes.Contains(denied, []byte(`"status":401`)) {
		t.Fatal("plaintext localhost query was not explicitly denied")
	}
	if newViiperClient(session.address, session.secret+"x").command(ctx, "bus/list", empty, time.Second) {
		t.Fatal("wrong key accepted")
	}
	if !newViiperClient(session.address, session.secret).command(ctx, "bus/list", empty, time.Second) {
		t.Fatal("authenticated query failed")
	}
	var peer *testUSBPeer
	neutral := [20]byte{0, 20}
	released := false
	b := &viiperBus{start: func(func() bool) (*viiperSession, bool) { return session, true }}
	b.scan = func() (uint8, bool) {
		if b.attached {
			if peer == nil {
				peer = testUSBImport(t, session.usb)
			}
			return 6, true // occupied positions 0 and 3
		}
		return 14, true
	}
	b.present = func(index uint32) bool {
		if !active {
			// release() checks the slot after sending neutral and before
			// removing the device. Read that report from the USB side.
			peer.expect(t, neutral)
			released = true
		}
		return index == 3 && b.attached
	}
	b.vibrate = func(index uint32, pair [2]byte) bool {
		if index != 3 {
			t.Fatal("unexpected position", index)
		}
		peer.transfer(t, []byte{0, 8, 0, pair[0], pair[1], 0, 0, 0})
		return true
	}
	p, reason := openXbox(2, status, func() (xboxBus, string) { return b, "" })
	if p == nil || p.index != 3 {
		t.Fatal("no verified position", reason)
	}
	defer p.release()
	peer.expect(t, neutral)
	press := []int{1, 123, -321, 22, -23, 255, 1}
	if p.apply(press) || !p.apply(make([]int, 7)) || !p.apply(press) {
		t.Fatal("neutral arming or input")
	}
	want := [20]byte{0, 20, 0, 16, 255, 1, 123, 0, 65, 1, 22, 0, 23, 0}
	peer.expect(t, want)
	active = false
	if p.apply(press) || !p.release() || !released || !b.closed || !b.eof {
		t.Fatal("focus revoke or detach")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatal("session directory left behind", files, err)
	}
}
