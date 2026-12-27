package main

import (
	"bufio"
	"fmt"
	"runtime"
	"time"
	"unsafe"
)

var (
	registerKey   = user32.NewProc("RegisterHotKey")
	unregisterKey = user32.NewProc("UnregisterHotKey")
	peek          = user32.NewProc("PeekMessageW")
	bounds        = user32.NewProc("GetWindowRect")
	dpiContext    = user32.NewProc("SetThreadDpiAwarenessContext")
)

// Use a thread hotkey, never a keyboard hook. VK_OEM_3 is the physical
// key above Tab on US and Russian keyboards. The helper holds the binding
// only while the selected, verified game is in the foreground.
func watchOverlay(game surface, reader *bufio.Reader) string {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if dpiContext.Find() == nil {
		previous, _, _ := dpiContext.Call(^uintptr(3))
		if previous != 0 {
			defer dpiContext.Call(previous)
		}
	}
	done := make(chan struct{})
	park := make(chan struct{})
	go func() {
		defer close(done)
		if b, err := reader.ReadByte(); err == nil && b == 'p' {
			close(park)
			_, _ = reader.ReadByte()
		}
	}()
	const id = 0x143
	registered := false
	unbind := func() {
		if registered {
			unregisterKey.Call(0, id)
			registered = false
		}
	}
	defer unbind()
	tick := time.NewTicker(60 * time.Millisecond)
	defer tick.Stop()
	var msg struct {
		hwnd           uintptr
		kind           uint32
		wparam, lparam uintptr
		stamp          uint32
		x, y           int32
		private        uint32
	}
	const wmHotkey = 0x0312
	var next, heartbeat time.Time
	last := ""
	for {
		select {
		case <-done:
			return "closed"
		case <-tick.C:
		}
		if !game.valid() {
			return "window"
		}
		// A stopped broadcast retains only window identity. Release the
		// overlay hotkey until a new explicit window selection starts a watcher.
		select {
		case <-park:
			unbind()
			tick.Reset(500 * time.Millisecond)
			continue
		default:
		}
		active := game.active()
		if !active {
			unbind()
		}
		if active && !registered && time.Now().After(next) {
			ok, _, _ := registerKey.Call(0, id, 0x4004, 0xc0) // MOD_NOREPEAT | MOD_SHIFT
			registered = ok != 0
			// Only back off when a different application owns the key.
			// After a successful binding we may switch away and back
			// within a second and should re-register immediately.
			if !registered {
				next = time.Now().Add(time.Second)
			}
		}
		toggle := false
		for {
			hit, _, _ := peek.Call(uintptr(unsafe.Pointer(&msg)), 0, wmHotkey, wmHotkey, 1)
			if hit == 0 {
				break
			}
			if msg.wparam == id && registered && game.active() {
				toggle = true
			}
		}
		state := "inactive"
		if active && !registered {
			state = "busy"
		}
		if registered {
			var r rect
			ok, _, _ := bounds.Call(uintptr(game.owner.Window), uintptr(unsafe.Pointer(&r)))
			if ok != 0 && game.active() {
				state = fmt.Sprintf("active %d %d %d %d", r.left, r.top, r.right-r.left, r.bottom-r.top)
				// The click-through cursor follows the same cropped client area
				// or visible DWM frame as the selected local capture. Neither
				// these rectangles nor desktop coordinates travel over the wire.
				hwnd := uintptr(game.owner.Window)
				frame, x, y, visible := windowsMetrics.frame(hwnd)
				client, read := windowsMetrics.client(hwnd)
				if visible && read && validClient(client) && frame.right > frame.left && frame.bottom > frame.top {
					state = fmt.Sprintf("active %d %d %d %d %d %d %d %d",
						frame.left, frame.top, frame.right-frame.left, frame.bottom-frame.top,
						x, y, client.right, client.bottom)
				}
			}
		}
		if state != last || (active && time.Now().After(heartbeat)) {
			heartbeat = time.Now().Add(450 * time.Millisecond)
			fmt.Println(state)
			last = state
		}
		if toggle && registered && game.active() {
			fmt.Println("toggle")
		}
	}
}
