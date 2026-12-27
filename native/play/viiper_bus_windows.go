//go:build amd64

package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"io"
	"math/bits"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"
)

type viiperSession struct {
	address, secret, usb string
	close                func() bool
}

type viiperBus struct {
	start                      func(func() bool) (*viiperSession, bool)
	scan                       func() (uint8, bool)
	present                    func(uint32) bool
	vibrate                    func(uint32, [2]byte) bool
	session                    *viiperSession
	api                        *viiperClient
	stream                     *viiperConn
	feedback                   chan [2]byte
	finished                   chan struct{}
	eof                        bool // read only after finished closes
	before                     uint8
	index                      uint32
	attached, verified, closed bool
}

func newViiperBus(system string, start func(func() bool) (*viiperSession, bool)) (xboxBus, string) {
	lib := syscall.NewLazyDLL(filepath.Join(system, "xinput1_4.dll"))
	caps := lib.NewProc("XInputGetCapabilities")
	set := lib.NewProc("XInputSetState")
	if caps.Find() != nil || set.Find() != nil {
		return nil, xboxUnavailable
	}
	present := func(index uint32) bool {
		var capabilities [32]byte
		code, _, _ := caps.Call(uintptr(index), 0, uintptr(unsafe.Pointer(&capabilities)))
		return code == 0 && capabilities[0] == 1 && capabilities[1] == 1
	}
	return &viiperBus{
		start:   start,
		scan:    func() (uint8, bool) { return freeXboxPositions(caps) },
		present: present,
		vibrate: func(index uint32, pair [2]byte) bool {
			// A wheel, stick or other device hot-plugged during PnP cannot
			// be our standard gamepad. Do not pulse it.
			if pair != [2]byte{} && !present(index) {
				return false
			}
			// Scale the two 8-bit motor values across XINPUT_VIBRATION.
			motors := [2]uint16{uint16(pair[0]) * 257, uint16(pair[1]) * 257}
			code, _, _ := set.Call(uintptr(index), uintptr(unsafe.Pointer(&motors)))
			return code == 0
		},
	}, ""
}

func (b *viiperBus) free() (uint8, bool) {
	free, ok := b.scan()
	if b.session == nil && !b.closed && ok {
		b.before = free
	}
	return free, ok
}

// Keep checking the original foreground and stdin during the server's
// password derivation, IOCTL and PnP wait. Only the owner calls active.
func whileViiperActive(active func() bool, run func(context.Context) bool) bool {
	if !active() {
		return false
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan bool, 1)
	go func() { done <- run(ctx) }()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case ok := <-done:
			return ok && active()
		case <-tick.C:
			if !active() {
				cancel()
				<-done
				return false
			}
		}
	}
}

func (b *viiperBus) plug(serial uint32, active func() bool) (bool, bool) {
	// No retry on another serial. This helper owns a fresh process.
	if serial != 1 || b.closed || b.session != nil || b.before == 0 || !active() {
		return false, false
	}
	var ok bool
	b.session, ok = b.start(active)
	if !ok || b.session == nil {
		return false, false
	}
	requested := false
	ok = whileViiperActive(active, func(ctx context.Context) bool {
		b.api = newViiperClient(b.session.address, b.session.secret)
		if b.api == nil || !b.api.command(ctx, viiperCreate, viiperCreated, 500*time.Millisecond) || ctx.Err() != nil {
			return false
		}
		requested = true
		b.attached = b.api.command(ctx, viiperAdd, viiperAdded, 2200*time.Millisecond)
		return b.attached
	})
	return ok, requested && !ok
}

// Drain feedback throughout the grant, including while input is idle.
// No rumble data or controls are sent back to guests.
func (b *viiperBus) readFeedback() {
	defer close(b.finished)
	for {
		data, err := b.stream.receive(2)
		if err != nil {
			b.eof = err == io.EOF
			return
		}
		select {
		case b.feedback <- [2]byte(data):
		default:
		}
	}
}

func (b *viiperBus) live() bool {
	if b.stream == nil || !b.attached || b.closed {
		return false
	}
	select {
	case <-b.finished:
		return false
	default:
		return true
	}
}

// v0.10.3 ignores LED reports. Require two fresh low-amplitude motor
// commands to return on our authenticated stream. No game input or
// controller button reads are used to identify a position.
func (b *viiperBus) confirmIndex(active func() bool) (ok bool) {
	var random [4]byte
	if _, err := rand.Read(random[:]); err != nil {
		return false
	}
	sent := false
	defer func() {
		if sent {
			ok = b.vibrate(b.index, [2]byte{}) && ok
		}
	}()
	for i := 0; i < 2; i++ {
		// Different ranges also ensure the second report changes.
		want := [2]byte{1 + random[i*2]%7 + byte(7*i), 1 + random[i*2+1]%14}
		mask, read := b.scan()
		if !read || mask != b.before&^(1<<b.index) || !active() || !b.live() {
			return false
		}
		// Exclude feedback queued before the challenge.
		for n := len(b.feedback); n > 0; n-- {
			<-b.feedback
		}
		if !b.vibrate(b.index, want) {
			return false
		}
		sent = true
		deadline := time.Now().Add(120 * time.Millisecond)
		matched := false
		for !matched {
			if !active() || time.Now().After(deadline) {
				return false
			}
			select {
			case got := <-b.feedback:
				matched = got == want
			case <-b.finished:
				return false
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	return true
}

func (b *viiperBus) waitReady(serial uint32, active func() bool) bool {
	if serial != 1 || !b.attached || b.stream != nil || b.closed {
		return false
	}
	connected := whileViiperActive(active, func(ctx context.Context) bool {
		b.stream = b.api.open(ctx, viiperStream, 500*time.Millisecond)
		if b.stream == nil {
			return false
		}
		b.feedback = make(chan [2]byte, 16)
		b.finished = make(chan struct{})
		go b.readFeedback()
		return b.stream.SetDeadline(time.Time{}) == nil
	})
	if !connected || !b.submit(serial, gamepad{}) {
		return false
	}
	// Give the server time to install its feedback callback before
	// issuing the first XInput motor command.
	time.Sleep(10 * time.Millisecond)
	until := time.Now().Add(2200 * time.Millisecond)
	for active() && b.live() && time.Now().Before(until) {
		after, ok := b.scan()
		if !ok {
			return false
		}
		if after == b.before {
			time.Sleep(10 * time.Millisecond)
			continue
		}
		if after&^b.before != 0 || bits.OnesCount8(b.before^after) != 1 {
			return false
		}
		b.index = uint32(bits.TrailingZeros8(b.before ^ after))
		b.verified = b.confirmIndex(active)
		return b.verified
	}
	return false
}

func (b *viiperBus) userIndex(serial uint32) (uint32, bool) {
	if serial != 1 || !b.verified || !b.live() {
		return 0, false
	}
	// Check only our confirmed position on the hot path. Once lost, a
	// controller taking the same position cannot revive the grant.
	b.verified = b.present(b.index)
	return b.index, b.verified
}

func viiperReport(state gamepad) [20]byte {
	var report [20]byte // buttons uint32, triggers, sticks, six reserved bytes
	binary.LittleEndian.PutUint32(report[:], uint32(state.Buttons&0xf3ff))
	report[4], report[5] = state.LT, state.RT
	for i, value := range [...]int16{state.LX, state.LY, state.RX, state.RY} {
		binary.LittleEndian.PutUint16(report[6+i*2:], uint16(value))
	}
	return report
}

func (b *viiperBus) submit(serial uint32, state gamepad) bool {
	if serial != 1 || !b.live() || state.Buttons&0x0c00 != 0 || !b.verified && state != (gamepad{}) {
		return false
	}
	report := viiperReport(state)
	if b.stream.SetWriteDeadline(time.Now().Add(30*time.Millisecond)) != nil || !b.stream.send(report[:]) {
		// A partial frame must never be continued by a later neutral.
		b.stream.Close()
		return false
	}
	return true
}

func (b *viiperBus) unplug(serial uint32) bool {
	if serial != 1 || !b.attached || b.closed {
		return false
	}
	b.attached = false
	drained := false
	if b.stream != nil {
		// The server reads complete reports until FIN. Wait for its EOF
		// before removing the device so the final neutral cannot be queued
		// behind a management command on a different TCP connection.
		if b.stream.CloseWrite() == nil {
			select {
			case <-b.finished:
				drained = b.eof
			case <-time.After(100 * time.Millisecond):
			}
		}
		b.stream.Close()
		<-b.finished
	}
	return b.api.command(context.Background(), viiperRemove, viiperRemoved, 300*time.Millisecond) && drained
}

func (b *viiperBus) close() bool {
	if b.closed {
		return false
	}
	ok := true
	if b.attached {
		ok = b.unplug(1)
	}
	b.closed = true
	if b.session != nil {
		ok = b.session.close() && ok
	}
	return ok
}
