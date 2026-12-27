//go:build amd64

package main

// Optional, explicitly requested system-wide Xbox controller. There is no
// install path, background service, native keyboard or mouse in this module.
// One verified game, one foreground grant, one helper, one bus handle.
import (
	"fmt"
	"time"
)

const (
	xboxUnavailable = "xbox-unavailable"
	xboxMissing     = "xbox-missing"
	xboxUntrusted   = "xbox-untrusted"
)

func (setup inputSetup) optionsValid() bool {
	if setup.Mode != "pad" {
		return !setup.VirtualXbox
	}
	return setup.VirtualXbox && setup.Slot >= 1 && setup.Slot <= 4 && setup.Confirm &&
		setup.Held == 0 && !setup.Text && !setup.WindowFrame
}
func (setup inputSetup) extraProbe() func() string {
	if setup != (inputSetup{Mode: "xbox-check", Slot: 1}) {
		return nil
	}
	return func() string { return xboxCheck(installedXboxBus) }
}
func (setup inputSetup) openPad(game surface, lost <-chan struct{}, lostFocus *bool) (device, string) {
	if !setup.VirtualXbox || !setup.optionsValid() {
		return nil, "invalid"
	}
	protected := gameGuard()
	active := func() bool {
		select {
		case <-lost:
			return false
		default:
			// A short interruption during PnP or a pending report
			// ends this grant even if the user switches right back.
			*lostFocus = *lostFocus || !game.active() || protected()
			return !*lostFocus
		}
	}
	controller, status := openXbox(setup.Slot, active, installedXboxBus)
	if controller == nil {
		return nil, status
	}
	return controller, fmt.Sprintf("ready xbox %d", controller.index)
}

type xboxBus interface {
	free() (uint8, bool)
	// An ambiguous kernel result cannot prove that a new target was never
	// created. Closing this handle always ends its own driver session.
	plug(serial uint32, active func() bool) (ok, uncertain bool)
	waitReady(serial uint32, active func() bool) bool
	userIndex(serial uint32) (uint32, bool)
	submit(serial uint32, state gamepad) bool
	unplug(serial uint32) bool
	close() bool
}

// The probe may query the driver version and XInput capabilities only.
func xboxCheck(open func() (xboxBus, string)) string {
	b, reason := open()
	if b == nil {
		return reason
	}
	free, ok := b.free()
	if !b.close() || !ok || free > 15 {
		return xboxUnavailable
	}
	return fmt.Sprintf("xbox-ready %d", free)
}

type xboxController struct {
	bus           xboxBus
	serial, index uint32
	active        func() bool
	acknowledged  bool
	armed         bool
}

func (p *xboxController) apply(f []int) bool {
	state, ok := padState(f)
	if !ok || state.Buttons&0x0c00 != 0 || p.bus == nil || !p.active() {
		return false
	}
	// A neutral report sent locally during attachment does not authorize
	// replaying held guest controls. Each grant starts at rest on the wire.
	if !p.armed && (state != (gamepad{}) || f[0] != 0) {
		return false
	}
	// Never redirect live input into a different XInput position.
	index, ok := p.bus.userIndex(p.serial)
	if !ok || index != p.index || !p.active() || !p.bus.submit(p.serial, state) || !p.active() {
		return false
	}
	p.armed = true
	return true
}

func (p *xboxController) release() bool {
	b := p.bus
	if b == nil {
		return p.acknowledged
	}
	p.bus = nil
	// The target may be leaving the foreground. Only the neutral report is
	// allowed after focus loss. Always attempt removal and close, even on IO
	// failure. Never unplug all targets or reopen a bus to clean up by slot.
	zero := b.submit(p.serial, gamepad{})
	index, known := b.userIndex(p.serial)
	detached := b.unplug(p.serial)
	closed := b.close()
	if !zero || !detached || !closed || !known || p.index >= 4 || p.index != index {
		return false
	}
	// Removal is asynchronous. Independently confirm the XInput position
	// disappeared. A new controller taking the index cannot count as proof.
	deadline := time.Now().Add(650 * time.Millisecond)
	for {
		mask, ok := b.free()
		if !ok {
			return false
		}
		if mask&(1<<p.index) != 0 {
			p.acknowledged = true
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// slot is the agreed LINK seat. Neither the bus serial nor the real XInput
// position is chosen by the guest. The latter is assigned by Windows.
func openXbox(slot int, active func() bool, open func() (xboxBus, string)) (*xboxController, string) {
	if slot < 1 || slot > 4 {
		return nil, "invalid"
	}
	if !active() {
		return nil, "focus"
	}
	b, reason := open()
	if b == nil {
		return nil, reason
	}
	before, ok := b.free()
	if !ok || before == 0 || before > 15 {
		b.close()
		return nil, xboxUnavailable
	}
	// Standard clients allocate serials from 1. Limit attempts and continue
	// only on explicit 'serial already in use', never on an uncertain reply.
	var p *xboxController
	for serial := uint32(1); serial <= 16; serial++ {
		if !active() {
			b.close()
			return nil, "focus"
		}
		plugged, uncertain := b.plug(serial, active)
		if uncertain {
			b.close()
			return nil, "unreleased\n" + xboxUnavailable
		}
		if plugged {
			p = &xboxController{bus: b, serial: serial, index: 4, active: active}
			break
		}
	}
	if p == nil {
		b.close()
		return nil, xboxUnavailable
	}
	if active() && b.waitReady(p.serial, active) {
		until := time.Now().Add(1600 * time.Millisecond)
		for active() {
			idx, known := b.userIndex(p.serial)
			if known {
				// Driver index alone is insufficient. Verify the previously
				// unused position has appeared via XInput itself.
				if idx >= 4 || before&(1<<idx) == 0 {
					break
				}
				p.index = idx
				after, read := b.free()
				if !read {
					break
				}
				if after == before&^(1<<idx) {
					if active() && b.submit(p.serial, gamepad{}) && active() {
						return p, ""
					}
					break
				}
				if after != before {
					// Hardware changed during PnP. A fresh check must account
					// for every occupied XInput position before granting input.
					break
				}
			}
			if time.Now().After(until) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	if !p.release() {
		return nil, "unreleased\n" + xboxUnavailable
	}
	if !active() {
		return nil, "focus"
	}
	return nil, xboxUnavailable
}
