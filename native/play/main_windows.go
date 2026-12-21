// A single local, consenting game window owns each instance. No global
// keyboard/mouse injection, desktop coordinates, arbitrary keys or text.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"syscall"
	"time"
	"unsafe"

	"craftcode.link/loopback/target"
)

var (
	user32     = syscall.NewLazyDLL("user32.dll")
	foreground = user32.NewProc("GetForegroundWindow")
	className  = user32.NewProc("GetClassNameW")
	classInfo  = user32.NewProc("GetClassLongW")
	getWindow  = user32.NewProc("GetWindow")
	clientRect = user32.NewProc("GetClientRect")
	message    = user32.NewProc("SendMessageTimeoutW")
	visible    = user32.NewProc("IsWindowVisible")
	minimized  = user32.NewProc("IsIconic")
)

type rect struct{ left, top, right, bottom int32 }
type surface struct {
	owner  target.Owner
	handle syscall.Handle
	class  string
}

func nameOf(window uintptr) string {
	var buf [128]uint16
	n, _, _ := className.Call(window, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || n >= 127 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

// Deliberately conservative. Do not send clicks to arbitrary programs, the
// shell, a game's launcher, dialogs, browser windows or system controls.
func gameClass(name string) bool {
	switch name {
	case "SDL_app", "SDL3_app", "GLFW30", "UnityWndClass", "UnrealWindow", "Godot", "LINK.PlayTest":
		return true
	}
	return false
}
func (s surface) valid() bool {
	if !s.owner.Valid(s.handle) {
		return false
	}
	w := uintptr(s.owner.Window)
	if nameOf(w) != s.class {
		return false
	}
	// Godot registers its game surface as "Engine" with a private DC.
	// Exclude its dialogs, transient windows and owned popups.
	if s.class == "Engine" {
		style, _, _ := classInfo.Call(w, uintptr(0xffffffe6)) // GCL_STYLE (-26)
		owner, _, _ := getWindow.Call(w, 4)                   // GW_OWNER
		return style&0x20 != 0 && owner == 0
	}
	return gameClass(s.class)
}
func (s surface) active() bool {
	if !s.valid() {
		return false
	}
	w := uintptr(s.owner.Window)
	current, _, _ := foreground.Call()
	shown, _, _ := visible.Call(w)
	hidden, _, _ := minimized.Call(w)
	return w == current && shown != 0 && hidden == 0
}

type device interface {
	apply([]int) bool
	release()
}

func run() string {
	reader := bufio.NewReaderSize(os.Stdin, 512)
	owner, h, err := target.Select(reader)
	if err != nil {
		return "window"
	}
	defer syscall.CloseHandle(h)
	surface := surface{owner, h, nameOf(uintptr(owner.Window))}
	if !surface.valid() {
		return "unsupported"
	}
	options, err := reader.ReadSlice('\n')
	var setup struct {
		Mode string
		Slot int
		Held int
	}
	if err != nil || len(options) > 80 || json.Unmarshal(options, &setup) != nil || setup.Slot < 1 || setup.Slot > 8 {
		return "invalid"
	}
	if setup.Mode == "overlay" {
		return watchOverlay(surface, reader)
	}
	if setup.Mode == "seats" {
		if !optedIn(surface) {
			return "turn"
		}
		return fmt.Sprintf("seats %d", availablePads(slotFree))
	}
	if setup.Mode == "release" {
		if setup.Held < 1 || setup.Held > 1023 {
			return "invalid"
		}
		(&turn{target: surface, mode: "both", held: setup.Held}).release()
		return "closed"
	}
	held := 0
	frames := make(chan []int)
	lost := make(chan struct{})
	go func() {
		defer close(lost)
		for {
			raw, err := reader.ReadSlice('\n')
			if err != nil || len(raw) > 96 {
				return
			}
			var frame []int
			if json.Unmarshal(raw, &frame) != nil {
				return
			}
			select {
			case frames <- frame:
			case <-time.After(100 * time.Millisecond):
				return
			}
		}
	}()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	until := time.Now().Add(11 * time.Second)
	for !surface.active() {
		if !surface.valid() {
			return "window"
		}
		if time.Now().After(until) {
			return "focus"
		}
		select {
		case <-lost:
			return "closed"
		case <-frames:
			return "invalid"
		case <-tick.C:
		}
	}
	var dev device
	switch setup.Mode {
	case "pointer", "actions", "both":
		dev = &turn{target: surface, mode: setup.Mode}
	case "pad":
		if setup.Slot > 4 {
			return "invalid"
		}
		dev = padFor(surface, setup.Slot)
		if dev == nil {
			return "pad"
		}
	default:
		return "invalid"
	}
	defer dev.release()
	fmt.Println("ready")
	until = time.Now().Add(1000 * time.Millisecond)
	for {
		select {
		case <-lost:
			return "closed"
		case <-tick.C:
			if !surface.active() {
				return "focus"
			}
			if time.Now().After(until) {
				return "timeout"
			}
		case frame := <-frames:
			if time.Now().After(until) {
				return "timeout"
			}
			if !surface.active() {
				return "focus"
			}
			if !dev.apply(frame) {
				return "input"
			}
			if setup.Mode != "pad" && held != frame[0] {
				held = frame[0]
				fmt.Println("held", held)
			}
			until = time.Now().Add(350 * time.Millisecond)
		}
	}
}
func main() { fmt.Println(run()) }
