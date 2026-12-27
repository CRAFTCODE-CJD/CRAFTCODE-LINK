//go:build amd64

package main

import (
	"context"
	"encoding/hex"
	"net"
	"strings"
	"testing"
	"time"
)

func TestViiperProbeNeverStartsServer(t *testing.T) {
	b := &viiperBus{
		start: func(func() bool) (*viiperSession, bool) { t.Fatal("started server"); return nil, false },
		scan:  func() (uint8, bool) { return 11, true },
	}
	if status := xboxCheck(func() (xboxBus, string) { return b, "" }); status != "xbox-ready 11" || !b.closed {
		t.Fatal(status)
	}
	if ok, _ := b.plug(1, func() bool { return true }); ok {
		t.Fatal("reused a closed probe")
	}
}

func TestViiperLocalOnlyAndAbortBeforeAttachment(t *testing.T) {
	secret := strings.Repeat("x", 32)
	for _, address := range []string{"localhost:3242", "192.0.2.1:3242", "[::1]:3242", "0.0.0.0:3242", "127.0.0.1:0", "127.0.0.2:1"} {
		if newViiperClient(address, secret) != nil {
			t.Fatal("accepted non-private address", address)
		}
	}
	stopped := 0
	b := &viiperBus{
		start: func(func() bool) (*viiperSession, bool) {
			return &viiperSession{address: "127.0.0.1:3242", secret: "", close: func() bool { stopped++; return true }}, true
		},
		scan: func() (uint8, bool) { return 15, true },
	}
	always := func() bool { return true }
	p, status := openXbox(1, always, func() (xboxBus, string) { return b, "" })
	if p != nil || status != xboxUnavailable || stopped != 1 || b.attached {
		t.Fatal("unauthenticated connection or leaked process", status, stopped)
	}
}

func TestViiperCancelPendingHandshake(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		c, err := listener.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		close(accepted)
		c.SetReadDeadline(time.Now().Add(time.Second))
		var buf [128]byte
		for {
			if _, err := c.Read(buf[:]); err != nil {
				return
			}
		}
	}()
	start := time.Now()
	ok := whileViiperActive(func() bool {
		select {
		case <-accepted:
			return false
		default:
			return true
		}
	}, func(ctx context.Context) bool {
		client := newViiperClient(listener.Addr().String(), strings.Repeat("y", 32))
		return client.command(ctx, viiperCreate, viiperCreated, 3*time.Second)
	})
	listener.Close()
	<-done
	if ok || time.Since(start) > 800*time.Millisecond {
		t.Fatal("did not cancel when foreground changed")
	}
}

func TestViiperIndexRequiresFreshFeedbackAndStableTopology(t *testing.T) {
	for _, fault := range []string{"", "mismatch", "lost", "hotplug", "disconnect", "reset"} {
		t.Run(fault, func(t *testing.T) {
			active := true
			mask := uint8(6) // 0 was occupied. Only 3 appeared.
			b := &viiperBus{before: 14, index: 3, attached: true, stream: &viiperConn{},
				feedback: make(chan [2]byte, 4), finished: make(chan struct{}),
				present: func(index uint32) bool { return mask&(1<<index) == 0 },
				scan:    func() (uint8, bool) { return mask, true }}
			var sent [][2]byte
			b.vibrate = func(index uint32, pair [2]byte) bool {
				if index != 3 || pair[0] > 14 || pair[1] > 14 {
					t.Fatal(index, pair)
				}
				sent = append(sent, pair)
				if pair == [2]byte{} {
					return fault != "reset"
				}
				switch fault {
				case "mismatch":
					pair = [2]byte{255, 255}
				case "lost":
					active = false
				case "hotplug":
					mask = 4
				case "disconnect":
					close(b.finished)
					return true
				}
				b.feedback <- pair
				return true
			}
			b.verified = b.confirmIndex(func() bool { return active })
			if b.verified != (fault == "") || len(sent) < 2 || sent[len(sent)-1] != [2]byte{} {
				t.Fatal("wrong confirmation or motors left on", b.verified, sent)
			}
			if fault == "" {
				if idx, ok := b.userIndex(1); !ok || idx != 3 || len(sent) != 3 || sent[0] == sent[1] {
					t.Fatal(idx, sent)
				}
				mask = 14
				if _, ok := b.userIndex(1); ok {
					t.Fatal("position disappeared")
				}
				mask = 6
				if _, ok := b.userIndex(1); ok {
					t.Fatal("accepted a replacement controller")
				}
			}
			if b.unplug(0) || b.unplug(2) || b.submit(2, gamepad{}) || b.submit(1, gamepad{Buttons: 0x400}) {
				t.Fatal("foreign device or guide button")
			}
		})
	}
}

func TestViiperGamepadWireFormat(t *testing.T) {
	state, ok := padState([]int{65535, 1, 2, -3, -4, 128, 255})
	report := viiperReport(state)
	if !ok || hex.EncodeToString(report[:]) != "fff3000080ff0100fefffdff0400000000000000" || viiperReport(gamepad{}) != [20]byte{} {
		t.Fatalf("wrong Xbox 360 state: %x", report)
	}
}
