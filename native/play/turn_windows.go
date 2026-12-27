package main

import (
	"syscall"
	"time"
	"unsafe"
)

// Every held bit keeps its original destination for key-up, even if a click
// changes focus. Never redirect a release to the next foreground application.
type turn struct {
	target                         surface
	mode                           string
	held                           int
	windowFrame, text, textBlocked bool
	addressBar                     bool
	search                         searchInput
	suppressed                     int
	blockedKeys                    int
	outsideBrowser                 bool
	blockedPoint                   uintptr
	browser                        *webGuard
	pos                            uintptr
	pointer, escape, backspace     recipient
	returnKey                      recipient
	pressed                        [10]recipient
	deadline, limit                time.Time
}

var directional = [...]uintptr{0x25, 0x26, 0x27, 0x28, 0x20, 0x0d, 0x24, 0x23}
var scan = [...]uintptr{0x14b, 0x148, 0x14d, 0x150, 0x39, 0x1c, 0x147, 0x14f}

type delivery uint8

const (
	refused delivery = iota
	delivered
	late
)

type dispatch func(recipient, uintptr, uintptr, uintptr, bool) delivery

// One bounded grace period per whole report, not per button. The pipe
// watchdog is 240 ms and release must also fit within the stop deadline.
func (t *turn) begin(ms time.Duration) {
	t.deadline = time.Now().Add(ms)
	t.limit = t.deadline.Add(60 * time.Millisecond)
}

func (t *turn) emit(to recipient, code, a, b uintptr, releasing bool) delivery {
	if !to.valid(t.target, releasing) {
		return refused
	}
	if !releasing && (code == 0x100 || code == 0x102) {
		focus, ok := t.target.focused()
		if !ok || focus != to {
			return refused
		}
	}
	if time.Until(t.deadline) < time.Millisecond && t.deadline.Before(t.limit) {
		t.deadline = t.limit
	}
	remaining := time.Until(t.deadline).Milliseconds()
	if remaining < 1 {
		return refused
	}
	var result uintptr
	// Do not wait indefinitely on a stalled window, activate it, or use an
	// asynchronous queue that could replay input after the grant is revoked.
	ok, _, err := message.Call(to.window, code, a, b, 0x23, uintptr(remaining), uintptr(unsafe.Pointer(&result)))
	if ok != 0 {
		return delivered
	}
	if err == syscall.Errno(1460) || err == syscall.Errno(0) && time.Until(t.deadline) < time.Millisecond {
		return late
	}
	return refused
}

// Only retry a release, never repeat a press on an ambiguous timeout.
func (t *turn) up(send dispatch, to recipient, code, a, b uintptr) bool {
	if time.Until(t.deadline) < time.Millisecond {
		t.deadline = t.limit
	}
	status := send(to, code, a, b, true)
	if status == late {
		t.deadline = t.limit
		status = send(to, code, a, b, true)
	}
	return status == delivered
}

func (t *turn) transition(bit int, down bool, to recipient, send dispatch) bool {
	index := 1 << bit
	if down {
		t.pressed[bit] = to
		t.held |= index
	} else {
		to = t.pressed[bit]
		if to.window == 0 {
			to = t.target.root()
		} // release-only recovery for the selected window
		t.held &^= index
	}
	var code, a, b uintptr
	if bit < 2 {
		code, a, b = uintptr(0x201+bit*3), uintptr(t.held&3), t.pos
	} else {
		code, a, b = 0x100, directional[bit-2], 1|(scan[bit-2]<<16)
		if !down {
			b |= 0xc0000000
		}
	}
	if !down {
		if !t.up(send, to, code+1, a, b) {
			t.held |= index
			return false
		}
		t.pressed[bit] = recipient{}
		return true
	}
	// A window can process a message after a timeout. Keep the bit in
	// the release set until neutral, EOF or watchdog. Never replay it.
	result := send(to, code, a, b, false)
	if result == late {
		t.deadline = t.limit
	}
	if result == refused {
		t.held &^= index
		t.pressed[bit] = recipient{}
		return false
	}
	return true
}

// During typing, Space and Enter may only arrive as one-shot commands.
func heldMask(mask int, text bool) int {
	if text {
		return mask &^ (64 | 128)
	}
	return mask
}

func (t *turn) apply(f []int) bool {
	t.begin(150 * time.Millisecond)
	if len(f) != 3 || f[0] < 0 || f[0] > 1023 || f[1] < 0 || f[1] > 65535 || f[2] < 0 || f[2] > 65535 {
		return false
	}
	if t.mode == "pointer" && f[0] > 3 || t.mode == "actions" && (f[0]&3 != 0 || f[1] != 0 || f[2] != 0) {
		return false
	}
	mask := heldMask(f[0], t.text)
	if mask != 0 {
		t.search = searchInput{}
	}
	if t.mode != "actions" {
		geometry, ok := pointerGeometryFor(uintptr(t.target.owner.Window), t.windowFrame, windowsMetrics)
		if !ok {
			return false
		}
		point, inside := geometry.mapPoint(f[1], f[2])
		var dest recipient
		if inside {
			dest, point, inside = t.target.recipientAt(point)
			if inside && isBrowserSurface(t.target.class) {
				// Do not walk the accessibility tree again for idle heartbeat
				// frames over a denied point. A fresh press always rechecks it.
				press := mask&^t.held&3 != 0
				if !press && t.outsideBrowser && t.blockedPoint == point {
					inside = false
				} else if press || dest != t.pointer || point != t.pos {
					if mask == 1 && t.held == 0 && t.suppressed == 0 && t.searchPermitted(webSearchClick) {
						zone := t.webDestination(webSearchClick, point)
						if zone == webChromeSearch {
							return t.searchClick(dest, point, t.emit, func() bool {
								return t.webDestination(webSearchActivate, point) == webChromeSearch
							})
						}
						inside = zone == webPage
					} else {
						inside = t.browserAllows(webPoint, point)
					}
					t.outsideBrowser, t.blockedPoint = !inside, point
				}
			}
			// While dragging, never hand a press to a sibling control.
			if t.held&3 != 0 && dest != t.pointer {
				inside = false
			}
		}
		mask = t.filterButtons(mask, inside)
		if inside && (t.pointer != dest || t.pos != point) {
			t.pointer, t.pos = dest, point
			switch t.emit(dest, 0x200, uintptr(t.held&3), point, false) {
			case refused:
				return false
			case late:
				// Drop only the late motion. Presses and releases must not
				// be lost just because the mouse moved during a slow frame.
				t.deadline = t.limit
			}
		}
	}
	// A blocked key must be lifted before it may be tried again in a
	// different field. Do not lose the entire turn on a denied browser UI.
	t.blockedKeys &= mask
	mask &^= t.blockedKeys
	for bit := 0; bit < 10; bit++ {
		if (mask^t.held)&(1<<bit) == 0 {
			continue
		}
		down := mask&(1<<bit) != 0
		target := t.pointer
		if bit >= 2 && down {
			var ok bool
			if !t.browserAllows(webKey, 0) {
				t.blockedKeys |= 1 << bit
				continue
			}
			target, ok = t.target.focused()
			if !ok {
				return false
			}
		}
		if !t.transition(bit, down, target, t.emit) {
			return false
		}
	}
	return true
}

// On exit release a drag at its last valid position. Returning over the
// client while still holding that button must not produce another press.
func (t *turn) filterButtons(mask int, inside bool) int {
	t.suppressed &= mask & 3
	if !inside {
		t.suppressed = mask & 3
	}
	return mask &^ t.suppressed
}

func (t *turn) release() bool {
	if t.browser != nil {
		close(t.browser.done)
		defer func(g *webGuard) {
			select {
			case <-g.stopped:
			case <-time.After(5 * time.Millisecond):
			}
		}(t.browser)
		t.browser = nil
	}
	t.begin(120 * time.Millisecond)
	if t.backspace.window != 0 && t.up(t.emit, t.backspace, 0x101, 0x08, 0xc00e0001) {
		t.backspace = recipient{}
	}
	if t.returnKey.window != 0 && t.up(t.emit, t.returnKey, 0x101, 0x0d, 0xc01c0001) {
		t.returnKey = recipient{}
	}
	if t.escape.window != 0 && t.up(t.emit, t.escape, 0x101, 0x1b, 0xc0010001) {
		t.escape = recipient{}
	}
	for bit := 0; bit < 10; bit++ {
		if t.held&(1<<bit) != 0 {
			t.transition(bit, false, recipient{}, t.emit)
		}
	}
	return t.held == 0 && t.escape.window == 0 && t.backspace.window == 0 && t.returnKey.window == 0
}
