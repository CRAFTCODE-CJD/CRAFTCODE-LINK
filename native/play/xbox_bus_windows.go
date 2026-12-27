//go:build amd64

package main

// Independent Go binding for the fixed, public Xbox 360 subset of ViGEmBus.
// ABI reference: https://github.com/nefarius/ViGEmClient/blob/master/include/ViGEm/km/BusShared.h
// Owner and close semantics: https://github.com/nefarius/ViGEmBus/blob/master/sys/Driver.cpp
// No arbitrary command numbers, device paths or buffers are accepted over IPC.
import (
	"encoding/binary"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

// FILE_DEVICE_BUS_EXTENDER, METHOD_BUFFERED, write access (read/write for index).
const (
	busWrite     = 0x2a<<16 | 2<<14
	ioctlPlug    = busWrite | 0x801<<2
	ioctlUnplug  = busWrite | 0x802<<2
	ioctlVersion = busWrite | 0x803<<2
	ioctlReady   = busWrite | 0x804<<2
	ioctlSubmit  = busWrite | 0xa02<<2
	ioctlIndex   = busWrite | 1<<14 | 0xa07<<2
)

var (
	xboxKernel     = syscall.NewLazyDLL("kernel32.dll")
	xboxNewEvent   = xboxKernel.NewProc("CreateEventW")
	xboxResetEvent = xboxKernel.NewProc("ResetEvent")
	xboxGetResult  = xboxKernel.NewProc("GetOverlappedResult")
)

type winXboxBus struct {
	handle, event syscall.Handle
	caps          *syscall.LazyProc
	serial        uint32
}

func (b *winXboxBus) close() bool {
	if b.handle == 0 {
		return false
	}
	ok := syscall.CloseHandle(b.handle) == nil
	b.handle = 0
	b.serial = 0
	if b.event != 0 {
		ok = syscall.CloseHandle(b.event) == nil && ok
		b.event = 0
	}
	return ok
}

// Query capabilities, not input state, to avoid reading other players' keys.
func (b *winXboxBus) free() (uint8, bool) {
	return freeXboxPositions(b.caps)
}

func freeXboxPositions(getCaps *syscall.LazyProc) (uint8, bool) {
	var mask uint8
	for i := 0; i < 4; i++ {
		var caps [8]uint32 // XINPUT_CAPABILITIES, with space for alignment
		code, _, _ := getCaps.Call(uintptr(i), 0, uintptr(unsafe.Pointer(&caps)))
		switch code {
		case 0:
		case 1167:
			mask |= 1 << i // ERROR_DEVICE_NOT_CONNECTED
		default:
			return 0, false
		}
	}
	return mask, true
}

func (b *winXboxBus) request(command uint32, data []byte, ms uint32) error {
	return b.requestUntil(command, data, ms, nil)
}

func (b *winXboxBus) requestUntil(command uint32, data []byte, ms uint32, active func() bool) error {
	if b.handle == 0 || b.event == 0 || len(data) == 0 {
		return syscall.EINVAL
	}
	if ok, _, _ := xboxResetEvent.Call(uintptr(b.event)); ok == 0 {
		return syscall.EINVAL
	}
	overlapped := &syscall.Overlapped{HEvent: b.event}
	size := uint32(len(data))
	var out *byte
	var needed uint32
	if command == ioctlIndex {
		out = &data[0]
		needed = size
	}
	// CancelIoEx only requests cancellation. Keep all buffers pinned until
	// the kernel reports completion, including on the timeout path.
	var pinned runtime.Pinner
	pinned.Pin(overlapped)
	pinned.Pin(&data[0])
	defer pinned.Unpin()
	err := syscall.DeviceIoControl(b.handle, command, &data[0], size, out, needed, nil, overlapped)
	if err != nil && err != syscall.ERROR_IO_PENDING {
		return err
	}
	timedOut := false
	if err == syscall.ERROR_IO_PENDING {
		// PnP can take seconds on first use. While waiting, watch the
		// foreground and the parent pipe at the same cadence as live input.
		until := time.Now().Add(time.Duration(ms) * time.Millisecond)
		if active != nil {
			ms = min(ms, 10)
		}
		for {
			wait, e := syscall.WaitForSingleObject(b.event, ms)
			if e == nil && wait == syscall.WAIT_OBJECT_0 {
				break
			}
			if e != nil || wait != syscall.WAIT_TIMEOUT || active == nil || !active() || time.Now().After(until) {
				timedOut = true
				syscall.CancelIoEx(b.handle, overlapped)
				break
			}
		}
	}
	var received uint32
	ok, _, failure := xboxGetResult.Call(uintptr(b.handle), uintptr(unsafe.Pointer(overlapped)), uintptr(unsafe.Pointer(&received)), 1)
	if timedOut {
		return syscall.ETIMEDOUT
	}
	if ok == 0 {
		return failure
	}
	if needed > 0 && received != needed {
		return syscall.EIO
	}
	return nil
}
func busHeader(data []byte, id uint32) {
	binary.LittleEndian.PutUint32(data, uint32(len(data)))
	binary.LittleEndian.PutUint32(data[4:], id)
}
func (b *winXboxBus) version() bool {
	var msg [8]byte
	busHeader(msg[:], 1)
	return b.request(ioctlVersion, msg[:], 250) == nil
}
func (b *winXboxBus) plug(serial uint32, active func() bool) (bool, bool) {
	if serial == 0 || serial > 16 || b.serial != 0 {
		return false, true
	}
	var msg [16]byte // Xbox360Wired=0. Driver chooses its standard VID/PID.
	busHeader(msg[:], serial)
	if err := b.requestUntil(ioctlPlug, msg[:], 500, active); err != nil {
		return false, err != syscall.Errno(87) // Serial occupied: ERROR_INVALID_PARAMETER
	}
	b.serial = serial
	return true, false
}
func (b *winXboxBus) waitReady(serial uint32, active func() bool) bool {
	if serial == 0 || serial != b.serial {
		return false
	}
	var msg [8]byte
	busHeader(msg[:], serial)
	return b.requestUntil(ioctlReady, msg[:], 2200, active) == nil
}
func (b *winXboxBus) userIndex(serial uint32) (uint32, bool) {
	if serial == 0 || serial != b.serial {
		return 0, false
	}
	var msg [12]byte
	busHeader(msg[:], serial)
	binary.LittleEndian.PutUint32(msg[8:], ^uint32(0))
	if b.request(ioctlIndex, msg[:], 30) != nil {
		return 0, false
	}
	idx := binary.LittleEndian.Uint32(msg[8:])
	return idx, idx < 4 && binary.LittleEndian.Uint32(msg[:]) == 12 && binary.LittleEndian.Uint32(msg[4:]) == serial
}
func xboxReport(serial uint32, state gamepad) [20]byte {
	var msg [20]byte
	busHeader(msg[:], serial)
	binary.LittleEndian.PutUint16(msg[8:], state.Buttons&0xf3ff)
	msg[10] = state.LT
	msg[11] = state.RT
	for i, v := range [...]int16{state.LX, state.LY, state.RX, state.RY} {
		binary.LittleEndian.PutUint16(msg[12+2*i:], uint16(v))
	}
	return msg
}
func (b *winXboxBus) submit(serial uint32, state gamepad) bool {
	if serial == 0 || serial != b.serial || state.Buttons&0x0c00 != 0 {
		return false
	}
	msg := xboxReport(serial, state)
	return b.request(ioctlSubmit, msg[:], 30) == nil
}
func (b *winXboxBus) unplug(serial uint32) bool {
	if serial == 0 || serial != b.serial {
		return false
	} // zero would mean all targets
	var msg [8]byte
	busHeader(msg[:], serial)
	b.serial = 0
	return b.request(ioctlUnplug, msg[:], 80) == nil
}
