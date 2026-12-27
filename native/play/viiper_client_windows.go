//go:build amd64

package main

// Fixed subset of the VIIPER 0.10.3 standalone TCP API. One process per
// grant, so the first device on a newly created bus is always 1-1. Never
// enumerate or reuse another process's buses. Wire protocol references:
// https://github.com/Alia5/VIIPER/tree/v0.10.3/clients
// https://github.com/Alia5/VIIPER/blob/v0.10.3/docs/api/overview.md
import (
	"context"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"time"

	"golang.org/x/crypto/chacha20poly1305"
)

const (
	viiperCreate  = "bus/create 1"
	viiperCreated = `{"busId":1}` + "\n"
	viiperAdd     = `bus/1/add {"type":"xbox360"}`
	viiperAdded   = `{"busId":1,"devId":"1","vid":"0x045e","pid":"0x028e","type":"xbox360","deviceSpecific":{"subType":1}}` + "\n"
	viiperStream  = "bus/1/1"
	viiperRemove  = "bus/1/remove 1"
	viiperRemoved = `{"busId":1,"devId":"1"}` + "\n"
)

type viiperClient struct {
	address string
	key     []byte
}

func newViiperClient(address, secret string) *viiperClient {
	peer, err := netip.ParseAddrPort(address)
	if err != nil || peer.Addr() != netip.AddrFrom4([4]byte{127, 0, 0, 1}) || peer.Port() == 0 || len(secret) < 16 || len(secret) > 256 {
		return nil
	}
	key, err := pbkdf2.Key(sha256.New, secret, []byte("VIIPER-Key-v1"), 100000, 32)
	if err != nil {
		return nil
	}
	return &viiperClient{address: peer.String(), key: key}
}

// Each command has its own authenticated connection. The data stream
// keeps one connection with one writer and one feedback reader.
type viiperConn struct {
	*net.TCPConn
	aead   cipher.AEAD
	tx, rx uint64
}

func (c *viiperConn) authenticate(key []byte) bool {
	var hello [5 + 32 + 32]byte
	copy(hello[:], "eVI1\x00")
	client := hello[5:37]
	if _, err := rand.Read(client); err != nil {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("VIIPER-Auth-v1"))
	mac.Write(client)
	copy(hello[37:], mac.Sum(nil))
	if n, err := c.Write(hello[:]); err != nil || n != len(hello) {
		return false
	}
	var reply [3 + 32]byte
	if _, err := io.ReadFull(c, reply[:]); err != nil || string(reply[:3]) != "OK\x00" {
		return false
	}
	digest := sha256.New()
	digest.Write(key)
	digest.Write(reply[3:])
	digest.Write(client)
	digest.Write([]byte("VIIPER-Session-v1"))
	aead, err := chacha20poly1305.New(digest.Sum(nil))
	c.aead = aead
	return err == nil
}

func (c *viiperConn) send(data []byte) bool {
	length := chacha20poly1305.NonceSize + len(data) + chacha20poly1305.Overhead
	packet := make([]byte, 16, 4+length)
	binary.BigEndian.PutUint32(packet, uint32(length))
	binary.BigEndian.PutUint64(packet[8:], c.tx)
	c.tx++
	packet = c.aead.Seal(packet, packet[4:16], data, nil)
	n, err := c.Write(packet)
	return err == nil && n == len(packet)
}

// Pin the expected reply size before allocating, including for feedback.
func (c *viiperConn) receive(size int) ([]byte, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(c, hdr[:]); err != nil {
		return nil, err
	}
	length := chacha20poly1305.NonceSize + size + chacha20poly1305.Overhead
	if binary.BigEndian.Uint32(hdr[:]) != uint32(length) {
		return nil, io.ErrUnexpectedEOF
	}
	packet := make([]byte, length)
	if _, err := io.ReadFull(c, packet); err != nil || binary.BigEndian.Uint32(packet) != 0 || binary.BigEndian.Uint64(packet[4:]) != c.rx {
		return nil, io.ErrUnexpectedEOF
	}
	c.rx++
	return c.aead.Open(nil, packet[:12], packet[12:], nil)
}

func (api *viiperClient) open(ctx context.Context, request string, timeout time.Duration) *viiperConn {
	dialer := net.Dialer{Timeout: 200 * time.Millisecond}
	socket, err := dialer.DialContext(ctx, "tcp4", api.address)
	if err != nil {
		return nil
	}
	c := &viiperConn{TCPConn: socket.(*net.TCPConn)}
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if c.SetDeadline(time.Now().Add(timeout)) != nil || !c.authenticate(api.key) ||
		ctx.Err() != nil || !c.send([]byte(request+"\x00")) {
		c.Close()
		return nil
	}
	return c
}

func (api *viiperClient) command(ctx context.Context, request, reply string, timeout time.Duration) bool {
	c := api.open(ctx, request, timeout)
	if c == nil {
		return false
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	data, err := c.receive(len(reply))
	return err == nil && string(data) == reply
}
