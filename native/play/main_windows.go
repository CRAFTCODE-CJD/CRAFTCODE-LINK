// Window-scoped overlay watcher and hotkey helper.
// It never sends keyboard/mouse input, window messages or data to the game.
// The only job is to hold the overlay hotkey while the verified selected
// window is in the foreground and to report its current bounds.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"syscall"
	"unsafe"

	"craftcode.link/loopback/target"
)

var (
	user32     = syscall.NewLazyDLL("user32.dll")
	foreground = user32.NewProc("GetForegroundWindow")
	className  = user32.NewProc("GetClassNameW")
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

// The helper is overlay-only. Any legacy input/seat/release command is
// rejected before a window is watched or any input path could exist.
type setup struct {
	mode string
}

func parseSetup(line []byte) (setup, bool) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(bytes.TrimSpace(line), &raw); err != nil || len(raw) != 1 {
		return setup{}, false
	}
	var mode string
	if err := json.Unmarshal(raw["mode"], &mode); err != nil || mode != "overlay" {
		return setup{}, false
	}
	return setup{mode: mode}, true
}

// Valid checks that the selected root window still belongs to the exact
// process/thread/creation identity and keeps its original window class.
// No game-class whitelist or input target list remains.
func (s surface) valid() bool {
	if s.class == "" || !s.owner.Valid(s.handle) {
		return false
	}
	return nameOf(uintptr(s.owner.Window)) == s.class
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
	line, err := reader.ReadSlice('\n')
	if err != nil || len(line) > 128 {
		return "invalid"
	}
	if config, ok := parseSetup(line); !ok || config.mode != "overlay" {
		return "unsupported"
	}
	return watchOverlay(surface, reader)
}
func main() { fmt.Println(run()) }
