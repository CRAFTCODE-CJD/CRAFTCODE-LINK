package main

// No global driver. The selected game must explicitly advertise the LINK
// receiver. Only that game's main window can receive an XINPUT_GAMEPAD.
import (
	"crypto/rand"
	"encoding/binary"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

const padMagic = 0x314b4c50
const padProp = "CRAFTCODE.LINK.Pad.v1"

var readProperty = user32.NewProc("GetPropW")
var readPad = systemPad()

func systemPad() *syscall.LazyProc {
	var sys [512]uint16
	size, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&sys[0])), uintptr(len(sys)))
	if size == 0 || size >= uintptr(len(sys)) {
		return nil
	}
	dll := syscall.NewLazyDLL(filepath.Join(syscall.UTF16ToString(sys[:size]), "xinput1_4.dll"))
	proc := dll.NewProc("XInputGetState")
	if proc.Find() != nil {
		return nil
	}
	return proc
}

func slotFree(slot int) bool {
	if slot < 1 || slot > 4 || readPad == nil {
		return false
	}
	var state [4]uint32
	status, _, _ := readPad.Call(uintptr(slot-1), uintptr(unsafe.Pointer(&state[0])))
	return status == 1167 // ERROR_DEVICE_NOT_CONNECTED; fail closed on every other error
}

func optedIn(s surface) bool {
	if !s.valid() {
		return false
	}
	key, _ := syscall.UTF16PtrFromString(padProp)
	value, _, _ := readProperty.Call(uintptr(s.owner.Window), uintptr(unsafe.Pointer(key)))
	return value == padMagic
}

type gamepad struct {
	Buttons        uint16
	LT, RT         uint8
	LX, LY, RX, RY int16
}
type report struct {
	Version, Slot, Action, Reserved uint8
	State                           gamepad
	Lease                           uint64
}
type pad struct {
	target surface
	slot   int
	lease  uint64
}

func availablePads(free func(int) bool) int {
	mask := 0
	for slot := 1; slot <= 4; slot++ {
		if free(slot) {
			mask |= 1 << (slot - 1)
		}
	}
	return mask
}

func padFor(s surface, slot int) device {
	if !optedIn(s) || !slotFree(slot) {
		return nil
	}
	var id [8]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil
	}
	p := &pad{s, slot, binary.LittleEndian.Uint64(id[:])}
	if p.lease == 0 || !p.send(1, gamepad{}) {
		return nil
	}
	return p
}

func (p *pad) send(action uint8, state gamepad) bool {
	if !optedIn(p.target) || action != 3 && (!p.target.active() || !slotFree(p.slot)) {
		return false
	}
	msg := report{Version: 1, Slot: uint8(p.slot), Action: action, State: state, Lease: p.lease}
	copyData := struct {
		Tag  uintptr
		Size uint32
		Data *report
	}{padMagic, uint32(unsafe.Sizeof(msg)), &msg}
	var result uintptr
	ok, _, _ := message.Call(uintptr(p.target.owner.Window), 0x004a, 0, uintptr(unsafe.Pointer(&copyData)), 0x23, 20, uintptr(unsafe.Pointer(&result)))
	runtime.KeepAlive(&msg)
	return ok != 0 && result == 1
}
func (p *pad) release() { p.send(3, gamepad{}) }
func (p *pad) apply(f []int) bool {
	state, ok := padState(f)
	return ok && p.send(2, state)
}

// Standard Gamepad API mapping. Do not copy the Guide button or reserved bits.
func padState(f []int) (gamepad, bool) {
	if len(f) != 7 || f[0] < 0 || f[0] > 65535 || f[5] < 0 || f[5] > 255 || f[6] < 0 || f[6] > 255 {
		return gamepad{}, false
	}
	for _, axis := range f[1:5] {
		if axis < -32767 || axis > 32767 {
			return gamepad{}, false
		}
	}
	var buttons uint16
	for i, bit := range [...]uint16{0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, 0, 0, 0x20, 0x10, 0x40, 0x80, 1, 2, 4, 8} {
		if f[0]&(1<<i) != 0 {
			buttons |= bit
		}
	}
	return gamepad{buttons, uint8(f[5]), uint8(f[6]), int16(f[1]), int16(-f[2]), int16(f[3]), int16(-f[4])}, true
}
