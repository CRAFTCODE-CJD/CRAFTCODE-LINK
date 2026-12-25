package main

// Backend-neutral lifecycle used by the system input proof of concept.
// It deliberately separates "neutralize" (loss of right: device identity and
// slot stay) from "destroy" (session/type change or emergency teardown).
// Tests exercise the state machine with a mock backend; the real signed
// Windows backend remains gated behind an explicit consented driver test.

import (
	"errors"
	"fmt"
	"sync"
)

var (
	ErrNoBackend = errors.New("BACKEND_UNAVAILABLE")
	ErrNoDevice  = errors.New("DEVICE_ABSENT")
	ErrInvalid   = errors.New("INVALID_REPORT")
)

// Report is the normalized controller state sent by the host. No raw input
// frames, key codes or pointer coordinates cross this interface.
type Report struct {
	Buttons uint16
	LX, LY  int16
	RX, RY  int16
	LT, RT  uint8
}

func (r Report) Valid() bool {
	return r.LX >= -32767 && r.LX <= 32767 && r.LY >= -32767 && r.LY <= 32767 &&
		r.RX >= -32767 && r.RX <= 32767 && r.RY >= -32767 && r.RY <= 32767
}

// Device is one persistent virtual controller. Identity must stay stable
// across Neutralize and later Update calls of the same type.
type Device interface {
	Identity() string
	Apply(Report) error
	Neutral() error
	Destroy() error
}

// Backend creates system-visible virtual devices. A real implementation wraps
// the signed driver's user-mode client; MockBackend is used only by tests.
type Backend interface {
	Name() string
	Available() bool
	Open(slot int) (Device, error)
}

type slotState struct {
	device  Device
	backend string
	active  bool
}

type Supervisor struct {
	mu      sync.Mutex
	backend Backend
	slots   map[int]*slotState
	events  []string
}

func NewSupervisor(backend Backend) *Supervisor {
	return &Supervisor{backend: backend, slots: map[int]*slotState{}}
}

func (s *Supervisor) Events() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, len(s.events))
	copy(out, s.events)
	return out
}

func (s *Supervisor) record(format string, args ...any) {
	s.events = append(s.events, fmt.Sprintf(format, args...))
}

func (s *Supervisor) EventsCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.events)
}

// Ensure creates a neutral device if the slot is empty. For an existing slot
// with the same backend type it reuses the device and never recreates it.
func (s *Supervisor) Ensure(slot int) (string, error) {
	if slot < 1 || slot > 8 {
		return "", ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.backend == nil || !s.backend.Available() {
		return "", ErrNoBackend
	}
	if st := s.slots[slot]; st != nil {
		if st.backend != s.backend.Name() {
			if err := st.device.Destroy(); err != nil {
				return "", err
			}
			delete(s.slots, slot)
		} else {
			return st.device.Identity(), nil
		}
	}
	dev, err := s.backend.Open(slot)
	if err != nil {
		return "", err
	}
	if err := dev.Neutral(); err != nil {
		_ = dev.Destroy()
		return "", err
	}
	s.slots[slot] = &slotState{device: dev, backend: s.backend.Name(), active: false}
	s.record("slot=%d created neutral identity=%s", slot, dev.Identity())
	return dev.Identity(), nil
}

func (s *Supervisor) Apply(slot int, report Report) error {
	if !report.Valid() {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.slots[slot]
	if st == nil {
		return ErrNoDevice
	}
	if err := st.device.Apply(report); err != nil {
		_ = st.device.Neutral()
		st.active = false
		return err
	}
	if !st.active {
		st.active = true
		s.record("slot=%d active identity=%s", slot, st.device.Identity())
	}
	return nil
}

// Neutralize releases all input for a slot but keeps the virtual device and
// its identity alive for a later valid grant.
func (s *Supervisor) Neutralize(slot int, reason string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.slots[slot]
	if st == nil {
		return ErrNoDevice
	}
	if err := st.device.Neutral(); err != nil {
		return err
	}
	if st.active {
		st.active = false
		s.record("slot=%d neutralized reason=%s identity=%s", slot, reason, st.device.Identity())
	}
	return nil
}

// Destroy removes the device completely (session end or type change).
func (s *Supervisor) Destroy(slot int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.slots[slot]
	if st == nil {
		return nil
	}
	err := st.device.Destroy()
	delete(s.slots, slot)
	s.record("slot=%d destroyed", slot)
	return err
}

// Emergency neutralizes every device first, then destroys them. It is
// idempotent and safe to call from a watchdog/crash handler.
func (s *Supervisor) Emergency(reason string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for slot, st := range s.slots {
		if st.active {
			_ = st.device.Neutral()
			s.record("slot=%d neutralized reason=%s", slot, reason)
		}
	}
	for slot, st := range s.slots {
		_ = st.device.Destroy()
		s.record("slot=%d destroyed", slot)
	}
	s.slots = map[int]*slotState{}
}

// MockBackend exists only for state-machine tests and local diagnostics.
type MockBackend struct {
	mu       sync.Mutex
	nextID   int
	devices  []*MockDevice
	FailOpen error
}

type MockDevice struct {
	id       string
	slot     int
	reports  int
	neutral  int
	destroy  int
	failNext bool
	last     *Report
}

func (d *MockDevice) Identity() string { return d.id }
func (d *MockDevice) Apply(r Report) error {
	d.reports++
	copy := r
	d.last = &copy
	return nil
}
func (d *MockDevice) Neutral() error {
	d.neutral++
	d.last = nil
	return nil
}
func (d *MockDevice) Destroy() error { d.destroy++; return nil }

func (b *MockBackend) Name() string  { return "mock" }
func (b *MockBackend) Available() bool { return true }

func (b *MockBackend) Open(slot int) (Device, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.FailOpen != nil {
		return nil, b.FailOpen
	}
	b.nextID++
	d := &MockDevice{id: fmt.Sprintf("mock-%d", b.nextID), slot: slot}
	b.devices = append(b.devices, d)
	return d, nil
}
