package main

import (
	"errors"
	"net"
	"os"
	"testing"
	"time"

	"github.com/pion/turn/v5"
)

func allocate(t *testing.T, b *bridge) *packetConn {
	t.Helper()
	p, _, err := b.AllocatePacketConn(turn.AllocateListenerConfig{Network: "udp4"})
	if err != nil {
		t.Fatal(err)
	}
	return p.(*packetConn)
}
func TestPairedDatagramsAndDestinationConfinement(t *testing.T) {
	a, b := newBridge("host"), newBridge("guest")
	defer a.close()
	defer b.close()
	ap, bp := allocate(t, a), allocate(t, b)
	payload := []byte("opaque DTLS fixture")
	if n, err := ap.WriteTo(payload, bp.LocalAddr()); err != nil || n != len(payload) {
		t.Fatal(n, err)
	}
	if !b.inject(<-a.output) {
		t.Fatal("injection rejected")
	}
	buf := make([]byte, 2048)
	n, from, err := bp.ReadFrom(buf)
	if err != nil || string(buf[:n]) != string(payload) || from.String() != ap.LocalAddr().String() {
		t.Fatal(n, from, err)
	}
	for _, addr := range []net.Addr{&net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 40000}, &net.UDPAddr{IP: net.IPv4(8, 8, 8, 8), Port: 53}, &net.UDPAddr{IP: b.local, Port: 39999}, &net.UDPAddr{IP: b.local, Port: 40004}, &net.TCPAddr{IP: b.local, Port: 40000}} {
		if _, err := ap.WriteTo(payload, addr); err == nil {
			t.Fatal("arbitrary destination accepted", addr)
		}
	}
	if _, err := a.AllocateConn(turn.AllocateConnConfig{}); err == nil {
		t.Fatal("TCP proxy accepted")
	}
	if _, _, err := a.AllocateListener(turn.AllocateListenerConfig{}); err == nil {
		t.Fatal("TCP listener accepted")
	}
}
func TestAllocationQuotaAndImmediateRevocation(t *testing.T) {
	b := newBridge("host")
	all := make([]*packetConn, slots)
	for i := range all {
		all[i] = allocate(t, b)
	}
	if _, _, err := b.AllocatePacketConn(turn.AllocateListenerConfig{Network: "udp4"}); err == nil {
		t.Fatal("allocation quota bypass")
	}
	if _, _, err := b.AllocatePacketConn(turn.AllocateListenerConfig{Network: "udp6"}); err == nil {
		t.Fatal("IPv6 allocation accepted")
	}
	done := make(chan error, 1)
	go func() { _, _, err := all[0].ReadFrom(make([]byte, 2048)); done <- err }()
	b.close()
	select {
	case err := <-done:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("blocked receiver survives close")
	}
	if _, _, err := b.AllocatePacketConn(turn.AllocateListenerConfig{Network: "udp4"}); !errors.Is(err, net.ErrClosed) {
		t.Fatal("closed bridge allocated", err)
	}
}
func TestBoundedQueuesRejectMalformedAndStalePackets(t *testing.T) {
	b := newBridge("host")
	defer b.close()
	p := allocate(t, b)
	for _, frame := range [][]byte{nil, {1, 0, 0}, {2, 0, 0, 1}, {1, 4, 0, 1}, {1, 0, 4, 1}, make([]byte, maxFrame+1)} {
		if b.inject(frame) {
			t.Fatal("malformed frame accepted")
		}
	}
	for i := 0; i < 32; i++ {
		if !b.inject([]byte{1, 0, 0, 1}) {
			t.Fatal("early queue limit")
		}
	}
	if b.inject([]byte{1, 0, 0, 1}) {
		t.Fatal("queue exceeded")
	}
	for i := 0; i < 32; i++ {
		<-p.input
	}
	p.input <- datagram{data: []byte{1}, created: time.Now().Add(-time.Second)}
	p.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
	if _, _, err := p.ReadFrom(make([]byte, 2048)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatal("stale packet delivered", err)
	}
}
func TestOutputDropsWholePacketsAtBound(t *testing.T) {
	b := newBridge("host")
	defer b.close()
	p := allocate(t, b)
	target := &net.UDPAddr{IP: b.remote, Port: 40000}
	for i := 0; i < 300; i++ {
		if _, err := p.WriteTo([]byte{1, 2, 3}, target); err != nil {
			t.Fatal(err)
		}
	}
	if len(b.output) != 128 {
		t.Fatal("unbounded output", len(b.output))
	}
	if frame := <-b.output; len(frame) != 6 {
		t.Fatal("partial packet")
	}
}
