// A session-owned TURN listener. Relayed datagrams never enter an OS UDP socket:
// the only destinations are four allocations in the pre-bound remote endpoint.
package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v5"
)

const slots = 4
const basePort = 40000
const maxPayload = 2048
const maxFrame = maxPayload + 3

var errDenied = errors.New("peer endpoint denied")

type config struct {
	Role     string `json:"role"`
	Username string `json:"username"`
	Password string `json:"password"`
}
type datagram struct {
	data    []byte
	source  int
	created time.Time
}
type bridge struct {
	mu            sync.Mutex
	local, remote net.IP
	allocations   map[int]*packetConn
	output        chan []byte
	closed        chan struct{}
	once          sync.Once
}
type packetConn struct {
	bridge       *bridge
	slot         int
	input        chan datagram
	closed       chan struct{}
	once         sync.Once
	mu           sync.Mutex
	readDeadline time.Time
	changed      chan struct{}
}

func newBridge(role string) *bridge {
	local, remote := net.IPv4(198, 18, 0, 1), net.IPv4(198, 18, 0, 2)
	if role == "guest" {
		local, remote = remote, local
	}
	return &bridge{local: local, remote: remote, allocations: make(map[int]*packetConn), output: make(chan []byte, 128), closed: make(chan struct{})}
}
func (b *bridge) Validate() error { return nil }
func (b *bridge) AllocatePacketConn(c turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	if c.Network != "udp4" && c.Network != "udp" {
		return nil, nil, errDenied
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	select {
	case <-b.closed:
		return nil, nil, net.ErrClosed
	default:
	}
	for slot := 0; slot < slots; slot++ {
		if b.allocations[slot] != nil {
			continue
		}
		p := &packetConn{bridge: b, slot: slot, input: make(chan datagram, 32), closed: make(chan struct{}), changed: make(chan struct{}, 1)}
		b.allocations[slot] = p
		return p, p.LocalAddr(), nil
	}
	return nil, nil, errDenied
}
func (b *bridge) AllocateListener(turn.AllocateListenerConfig) (net.Listener, net.Addr, error) {
	return nil, nil, errDenied
}
func (b *bridge) AllocateConn(turn.AllocateConnConfig) (net.Conn, error) { return nil, errDenied }
func (b *bridge) inject(frame []byte) bool {
	if len(frame) < 4 || len(frame) > maxFrame || frame[0] != 1 || int(frame[1]) >= slots || int(frame[2]) >= slots {
		return false
	}
	b.mu.Lock()
	p := b.allocations[int(frame[2])]
	b.mu.Unlock()
	if p == nil {
		return false
	}
	packet := datagram{data: append([]byte(nil), frame[3:]...), source: int(frame[1]), created: time.Now()}
	select {
	case <-p.closed:
		return false
	case p.input <- packet:
		return true
	default:
		return false
	}
}
func (b *bridge) close() {
	b.once.Do(func() {
		close(b.closed)
		b.mu.Lock()
		all := make([]*packetConn, 0, len(b.allocations))
		for _, p := range b.allocations {
			all = append(all, p)
		}
		b.mu.Unlock()
		for _, p := range all {
			p.Close()
		}
	})
}
func (p *packetConn) LocalAddr() net.Addr {
	return &net.UDPAddr{IP: p.bridge.local, Port: basePort + p.slot}
}
func (p *packetConn) ReadFrom(target []byte) (int, net.Addr, error) {
	for {
		p.mu.Lock()
		deadline := p.readDeadline
		p.mu.Unlock()
		var alarm <-chan time.Time
		var timer *time.Timer
		if !deadline.IsZero() {
			if !deadline.After(time.Now()) {
				return 0, nil, os.ErrDeadlineExceeded
			}
			timer = time.NewTimer(time.Until(deadline))
			alarm = timer.C
		}
		select {
		case <-p.closed:
			if timer != nil {
				timer.Stop()
			}
			return 0, nil, net.ErrClosed
		case <-alarm:
			return 0, nil, os.ErrDeadlineExceeded
		case <-p.changed:
			if timer != nil {
				timer.Stop()
			}
			continue
		case packet := <-p.input:
			if timer != nil {
				timer.Stop()
			}
			if time.Since(packet.created) > 200*time.Millisecond {
				continue
			}
			if len(target) < len(packet.data) {
				return 0, nil, io.ErrShortBuffer
			}
			return copy(target, packet.data), &net.UDPAddr{IP: p.bridge.remote, Port: basePort + packet.source}, nil
		}
	}
}
func (p *packetConn) WriteTo(payload []byte, addr net.Addr) (int, error) {
	peer, ok := addr.(*net.UDPAddr)
	if !ok || !peer.IP.Equal(p.bridge.remote) || peer.Port < basePort || peer.Port >= basePort+slots || len(payload) < 1 || len(payload) > maxPayload {
		return 0, errDenied
	}
	select {
	case <-p.closed:
		return 0, net.ErrClosed
	default:
	}
	frame := make([]byte, len(payload)+3)
	frame[0] = 1
	frame[1] = byte(p.slot)
	frame[2] = byte(peer.Port - basePort)
	copy(frame[3:], payload)
	select {
	case <-p.bridge.closed:
		return 0, net.ErrClosed
	case p.bridge.output <- frame:
	default:
	}
	// This is a datagram boundary: overload drops a whole packet, never half.
	return len(payload), nil
}
func (p *packetConn) Close() error {
	p.once.Do(func() {
		close(p.closed)
		p.bridge.mu.Lock()
		if p.bridge.allocations[p.slot] == p {
			delete(p.bridge.allocations, p.slot)
		}
		p.bridge.mu.Unlock()
	})
	return nil
}
func (p *packetConn) SetDeadline(t time.Time) error { return p.SetReadDeadline(t) }
func (p *packetConn) SetReadDeadline(t time.Time) error {
	p.mu.Lock()
	p.readDeadline = t
	p.mu.Unlock()
	select {
	case p.changed <- struct{}{}:
	default:
	}
	return nil
}
func (p *packetConn) SetWriteDeadline(time.Time) error { return nil } // WriteTo never waits.

type boundedListener struct {
	net.Listener
	mu          sync.Mutex
	connections map[*boundedConn]struct{}
}
type boundedConn struct {
	net.Conn
	owner *boundedListener
	once  sync.Once
}

func (l *boundedListener) Accept() (net.Conn, error) {
	for {
		raw, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		l.mu.Lock()
		if len(l.connections) >= 8 {
			l.mu.Unlock()
			raw.Close()
			continue
		}
		c := &boundedConn{Conn: raw, owner: l}
		l.connections[c] = struct{}{}
		l.mu.Unlock()
		return c, nil
	}
}
func (c *boundedConn) Read(p []byte) (int, error) {
	c.Conn.SetReadDeadline(time.Now().Add(75 * time.Second))
	return c.Conn.Read(p)
}
func (c *boundedConn) Write(p []byte) (int, error) {
	c.Conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	return c.Conn.Write(p)
}
func (c *boundedConn) Close() error {
	var err error
	c.once.Do(func() { err = c.Conn.Close(); c.owner.mu.Lock(); delete(c.owner.connections, c); c.owner.mu.Unlock() })
	return err
}
func (l *boundedListener) Close() error {
	err := l.Listener.Close()
	l.mu.Lock()
	all := make([]*boundedConn, 0, len(l.connections))
	for c := range l.connections {
		all = append(all, c)
	}
	l.mu.Unlock()
	for _, c := range all {
		c.Close()
	}
	return err
}

func readFrame(r io.Reader, max int) ([]byte, error) {
	var size [4]byte
	if _, err := io.ReadFull(r, size[:]); err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint32(size[:]))
	if n < 1 || n > max {
		return nil, errDenied
	}
	data := make([]byte, n)
	_, err := io.ReadFull(r, data)
	return data, err
}
func writeFrame(w io.Writer, data []byte) error {
	var size [4]byte
	binary.BigEndian.PutUint32(size[:], uint32(len(data)))
	if _, err := w.Write(size[:]); err != nil {
		return err
	}
	_, err := w.Write(data)
	return err
}
func run() error {
	reader := bufio.NewReaderSize(os.Stdin, 4096)
	raw, err := readFrame(reader, 1024)
	if err != nil {
		return err
	}
	var cfg config
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&cfg); err != nil {
		return err
	}
	if cfg.Role != "host" && cfg.Role != "guest" || len(cfg.Username) != 32 || len(cfg.Password) != 64 {
		return errDenied
	}
	b := newBridge(cfg.Role)
	defer b.close()
	tcp, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	listener := &boundedListener{Listener: tcp, connections: make(map[*boundedConn]struct{})}
	defer listener.Close()
	logs := logging.NewDefaultLoggerFactory()
	logs.Writer = io.Discard
	key := turn.GenerateAuthKey(cfg.Username, "link-media.invalid", cfg.Password)
	server, err := turn.NewServer(turn.ServerConfig{LoggerFactory: logs, Realm: "link-media.invalid", InboundMTU: maxPayload + 64,
		AuthHandler: func(r *turn.RequestAttributes) (string, []byte, bool) {
			return cfg.Username, key, r.Username == cfg.Username
		},
		AllocationLifetime: time.Minute,
		ListenerConfigs:    []turn.ListenerConfig{{Listener: listener, RelayAddressGenerator: b, PermissionHandler: func(_ net.Addr, ip net.IP) bool { return ip.Equal(b.remote) }}},
	})
	if err != nil {
		return err
	}
	defer server.Close()
	ready, _ := json.Marshal(map[string]any{"port": tcp.Addr().(*net.TCPAddr).Port, "v": 1})
	if err = writeFrame(os.Stdout, append([]byte{0}, ready...)); err != nil {
		return err
	}
	go func() {
		for {
			select {
			case <-b.closed:
				return
			case frame := <-b.output:
				if writeFrame(os.Stdout, frame) != nil {
					b.close()
					listener.Close()
					os.Stdin.Close()
					return
				}
			}
		}
	}()
	for {
		frame, err := readFrame(reader, maxFrame)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		b.inject(frame)
	}
}
func main() {
	if run() != nil {
		os.Exit(1)
	}
}
