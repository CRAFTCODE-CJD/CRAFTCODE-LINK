// One local, explicitly selected foreground window per input grant.
// No global mouse/keyboard input, desktop coordinates or arbitrary key codes.
// A system controller requires a separate foreground-limited, explicit grant.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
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

func (s surface) valid() bool {
	return s.owner.Valid(s.handle) && nameOf(uintptr(s.owner.Window)) == s.class
}
func (s surface) active() bool {
	if !s.valid() || !s.permitted() {
		return false
	}
	w := uintptr(s.owner.Window)
	current, _, _ := foreground.Call()
	shown, _, _ := visible.Call(w)
	hidden, _, _ := minimized.Call(w)
	on, _, _ := enabled.Call(w)
	if w != current || shown == 0 || hidden != 0 || on == 0 {
		return false
	}
	_, ok := s.currentUI()
	return ok
}

type device interface {
	apply([]int) bool
	release() bool
}

// A clean process exit alone says nothing about delivery of the last key-up
// or button-up. Only the owning helper can confirm it.
func releaseStatus(dev device) string {
	if dev.release() {
		return "neutral"
	}
	return "unreleased"
}

type inputSetup struct {
	Mode        string
	Slot        int
	Held        int
	Confirm     bool
	Text        bool
	AddressBar  bool
	WindowFrame bool
	VirtualXbox bool
}

func parseSetup(options []byte) (inputSetup, bool) {
	var setup inputSetup
	// Unknown, duplicate or null fields cannot silently downgrade a grant.
	// Go normally accepts case-insensitive keys, last writer wins.
	// The only longer setup is a window-frame typing grant with explicit
	// Chrome search. All other devices retain their original 80-byte limit.
	if len(options) > 89 || !json.Valid(options) {
		return inputSetup{}, false
	}
	decoder := json.NewDecoder(bytes.NewReader(options))
	if tok, err := decoder.Token(); err != nil || tok != json.Delim('{') {
		return inputSetup{}, false
	}
	fields := map[string]any{
		"mode": &setup.Mode, "slot": &setup.Slot, "held": &setup.Held,
		"confirm": &setup.Confirm, "text": &setup.Text, "windowFrame": &setup.WindowFrame,
		"addressBar":  &setup.AddressBar,
		"virtualXbox": &setup.VirtualXbox,
	}
	count := 0
	for decoder.More() {
		key, err := decoder.Token()
		field, ok := key.(string)
		if err != nil || !ok || fields[field] == nil || decoder.Decode(fields[field]) != nil {
			return inputSetup{}, false
		}
		delete(fields, field)
		count++
	}
	if setup.Slot < 1 || setup.Slot > 8 || bytes.Contains(options, []byte("null")) {
		return inputSetup{}, false
	}
	if fields["virtualXbox"] == nil && (!setup.VirtualXbox || setup.Mode != "pad" || count != 4) {
		return inputSetup{}, false
	}
	if setup.Mode == "xbox-check" && count != 2 {
		return inputSetup{}, false
	}
	if setup.WindowFrame && setup.Mode != "pointer" && setup.Mode != "both" {
		return inputSetup{}, false
	}
	if len(options) > 80 && !(setup.AddressBar && setup.WindowFrame) {
		return inputSetup{}, false
	}
	if fields["addressBar"] == nil && (!setup.AddressBar || !setup.Text) {
		return inputSetup{}, false
	}
	if setup.Text && (setup.Mode != "both" || !setup.Confirm) {
		return inputSetup{}, false
	}
	if setup.Mode != "release" && setup.Held != 0 {
		return inputSetup{}, false
	}
	switch setup.Mode {
	case "overlay", "seats", "release", "pointer", "actions", "both", "pad":
		return setup, setup.optionsValid()
	default:
		return setup, setup.extraProbe() != nil
	}
}

func run() string {
	// No window, controller or guest input is opened by the Settings checks.
	if len(os.Args) > 1 {
		if len(os.Args) == 2 {
			switch os.Args[1] {
			case "--assistance-check", "--assistance-open":
				return assistanceCommand(os.Args[1:])
			case "--usbip-check":
				if managedSleep() {
					return "ready"
				}
				return usbipStatus()
			case "--power-state", "--power-hold", "--power-recover", "--automatic-ru", "--automatic-en", "--compatible-ru", "--compatible-en":
				return powerCommand(os.Args[1])
			case "--adapter-guard", "--adapter-check":
				if guard := gameStatus(); guard != "ok" {
					return guard
				}
				self, err := syscall.GetCurrentProcess()
				level, ok := integrityLevel(self)
				if err != nil || !ok || level > 0x2000 {
					return "privilege"
				}
				if os.Args[1] == "--adapter-check" {
					return viiperStatus()
				}
				return "ok"
			}
		}
		return "invalid"
	}
	reader := bufio.NewReaderSize(os.Stdin, 512)
	owner, h, err := target.Select(reader)
	if err != nil {
		return "window"
	}
	defer syscall.CloseHandle(h)
	options, err := reader.ReadSlice('\n')
	setup, valid := parseSetup(options)
	if err != nil || !valid {
		return "invalid"
	}
	// Deny before any game class/property inspection, hotkey, XInput
	// probe or device access. Keep the existing identity checks on cleanup.
	if reason := selectedWindowPolicy(setup.Mode, h, selectedApplication); reason != "" {
		return reason
	}
	surface := surface{owner, h, nameOf(uintptr(owner.Window))}
	if !surface.valid() {
		return "unsupported"
	}
	if setup.Mode == "pad" || setup.Mode == "xbox-check" {
		if isBrowserSurface(surface.class) || gameGuard()() {
			return "view-only"
		}
		self, err := syscall.GetCurrentProcess()
		if level, ok := integrityLevel(self); err != nil || !ok || level > 0x2000 {
			return "privilege"
		}
	}
	if setup.Mode == "release" && protectedClass(surface.class) {
		return "view-only"
	}
	if setup.Mode != "release" {
		if !surface.permitted() {
			return "view-only"
		}
		if reason := inputAccess(h, integrityLevel); reason != "" {
			return reason
		}
	}
	if setup.Mode == "overlay" {
		return watchOverlay(surface, reader)
	}
	if setup.Mode == "seats" {
		if surface.isChrome() {
			return "turn-chrome"
		}
		return "turn"
	}
	if probe := setup.extraProbe(); probe != nil {
		return probe()
	}
	if setup.Mode == "release" {
		if setup.Held < 1 || setup.Held > 1023 {
			return "invalid"
		}
		return releaseStatus(&turn{target: surface, mode: "both", held: setup.Held})
	}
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
			if bytes.Contains(raw, []byte("null")) || json.Unmarshal(raw, &frame) != nil {
				return
			}
			select {
			case frames <- frame:
			case <-time.After(240 * time.Millisecond):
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
	// The seat probe is only a hint. Check the original process again after
	// waiting for focus and before granting a turn. Never gate release on it.
	if reason := inputAccess(h, integrityLevel); reason != "" {
		return reason
	}
	var dev device
	var lostFocus bool
	ready := "ready"
	switch setup.Mode {
	case "pointer", "actions", "both":
		selected := &turn{target: surface, mode: setup.Mode, windowFrame: setup.WindowFrame, text: setup.Text}
		if setup.AddressBar {
			if !surface.isChrome() {
				return "unsupported"
			}
			selected.addressBar = true
		}
		selected.prepareBrowser()
		dev = selected
	case "pad":
		if setup.Slot > 4 {
			return "invalid"
		}
		dev, ready = setup.openPad(surface, lost, &lostFocus)
		if dev == nil {
			return ready
		}
	default:
		return "invalid"
	}
	pipe := inputPipe{frames: frames, lost: lost, tick: tick.C, out: os.Stdout}
	return setup.stream(pipe, dev, ready, func() bool { return !lostFocus && surface.active() })
}

type inputPipe struct {
	frames <-chan []int
	lost   <-chan struct{}
	tick   <-chan time.Time
	out    io.Writer
}

// From this point on the stream owns the device. Even if the parent stops
// reading or the first receipt fails, the same owner must release it.
func (setup inputSetup) stream(pipe inputPipe, dev device, ready string, active func() bool) (reason string) {
	defer func() {
		status := releaseStatus(dev)
		if setup.Confirm {
			// Write both lines together so a final focus event follows its receipt.
			reason = status + "\n" + reason
		}
	}()
	if _, err := fmt.Fprintln(pipe.out, ready); err != nil {
		return "closed"
	}
	held, applied := 0, 0
	until := time.Now().Add(time.Second)
	for {
		select {
		case <-pipe.lost:
			return "closed"
		case <-pipe.tick:
			if !active() {
				return "focus"
			}
			if time.Now().After(until) {
				return "timeout"
			}
		case frame := <-pipe.frames:
			if time.Now().After(until) {
				return "timeout"
			}
			if !active() {
				return "focus"
			}
			if len(frame) == 1 || len(frame) == 2 || len(frame) == 4 && frame[0] == wheelStep {
				turn, ok := dev.(*turn)
				if !ok {
					return "input"
				}
				status, ok := turn.single(frame)
				if !ok {
					if !active() {
						return "focus"
					}
					return "input"
				}
				if status != "" {
					if _, err := fmt.Fprintln(pipe.out, status); err != nil {
						return "closed"
					}
				}
				// A one-shot command cannot keep stale buttons down if state reports stopped.
				if turn.held == 0 {
					until = time.Now().Add(350 * time.Millisecond)
				}
				continue
			}
			if !dev.apply(frame) {
				if !active() {
					return "focus"
				}
				return "input"
			}
			if setup.WindowFrame {
				actual := dev.(*turn).held
				if held != frame[0] || applied != actual {
					held, applied = frame[0], actual
					if _, err := fmt.Fprintln(pipe.out, "held", held, applied); err != nil {
						return "closed"
					}
				}
			} else if setup.Mode != "pad" && held != frame[0] {
				held = frame[0]
				if _, err := fmt.Fprintln(pipe.out, "held", held); err != nil {
					return "closed"
				}
			}
			until = time.Now().Add(350 * time.Millisecond)
		}
	}
}
func main() { fmt.Println(run()) }
