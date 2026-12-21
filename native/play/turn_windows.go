package main

import (
	"time"
	"unsafe"
)

// Fixed game actions. Wire buttons are not virtual keys. No system
// modifiers, shortcuts, free-form characters or cursor warping.
type turn struct {
	target   surface
	mode     string
	held     int
	pos      uintptr
	deadline time.Time
}

var directional = [...]uintptr{0x25, 0x26, 0x27, 0x28, 0x20, 0x0d, 0x24, 0x23}
var scan = [...]uintptr{0x14b, 0x148, 0x14d, 0x150, 0x39, 0x1c, 0x147, 0x14f}

func (t *turn) emit(code, a, b uintptr, releasing bool) bool {
	if !t.target.valid() || (!releasing && !t.target.active()) {
		return false
	}
	var result uintptr
	// Bound the wait and address only the selected HWND. No focus or desktop
	// manipulation and no retries against the next foreground application.
	// A 30 Hz game can take 33 ms to service a window message. Share
	// a single deadline across the entire report, not per button.
	remaining := time.Until(t.deadline).Milliseconds()
	if remaining < 1 {
		return false
	}
	ok, _, _ := message.Call(uintptr(t.target.owner.Window), code, a, b, 0x23, uintptr(remaining), uintptr(unsafe.Pointer(&result)))
	return ok != 0
}
func (t *turn) transition(bit int, down bool) (ok bool) {
	index := 1 << bit
	if down {
		t.held |= index
	} else {
		t.held &^= index
		// A timed-out key-up may never have reached the game. Keep it
		// in the release set until the verified window accepts it.
		defer func() {
			if !ok {
				t.held |= index
			}
		}()
	}
	if bit < 2 {
		code := uintptr(0x201 + bit*3)
		if !down {
			code++
		}
		return t.emit(code, uintptr(t.held&3), t.pos, !down)
	}
	code, arg := uintptr(0x100), 1|(scan[bit-2]<<16)
	if !down {
		code++
		arg |= 0xc0000000
	}
	return t.emit(code, directional[bit-2], arg, !down)
}

func (t *turn) apply(f []int) bool {
	t.deadline = time.Now().Add(80 * time.Millisecond)
	if len(f) != 3 || f[0] < 0 || f[0] > 1023 || f[1] < 0 || f[1] > 65535 || f[2] < 0 || f[2] > 65535 {
		return false
	}
	if t.mode == "pointer" && f[0] > 3 || t.mode == "actions" && (f[0]&3 != 0 || f[1] != 0 || f[2] != 0) {
		return false
	}
	if t.mode != "actions" {
		var r rect
		ok, _, _ := clientRect.Call(uintptr(t.target.owner.Window), uintptr(unsafe.Pointer(&r)))
		if ok == 0 || r.right < 2 || r.bottom < 2 || r.right > 32767 || r.bottom > 32767 {
			return false
		}
		x, y := f[1]*(int(r.right)-1)/65535, f[2]*(int(r.bottom)-1)/65535
		point := uintptr(x | (y << 16))
		if t.pos != point {
			t.pos = point
			if !t.emit(0x200, uintptr(t.held&3), t.pos, false) {
				return false
			}
		}
	}
	for bit := 0; bit < 10; bit++ {
		if (f[0]^t.held)&(1<<bit) != 0 && !t.transition(bit, f[0]&(1<<bit) != 0) {
			return false
		}
	}
	return true
}
func (t *turn) release() {
	t.deadline = time.Now().Add(120 * time.Millisecond)
	for bit := 0; bit < 10; bit++ {
		if t.held&(1<<bit) != 0 {
			t.transition(bit, false)
		}
	}
}
