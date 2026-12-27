//go:build amd64

package padpower

import (
	"encoding/binary"
	"errors"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// https://github.com/vadimgrn/usbip-win2/blob/v.0.9.8.1/include/usbip/vhci.h
// Only these two read queries. Both getters require FILE_READ_DATA and
// FILE_WRITE_DATA in the official ABI. No setter, attach or detach requests.
const (
	getImported   = 0x22<<16 | 3<<14 | 0x802<<2
	getPersistent = 0x22<<16 | 3<<14 | 0x804<<2
	// MSVC aligns each base class separately to four bytes. Location is
	// 2 DWORDs, busid[32], service[32], host[1025]. Properties are 12 bytes,
	// serial[16], iSerial and wsk_events. ANY_SIZE_ARRAY contains one entry.
	locationBytes   = (8 + 32 + 32 + 1025 + 3) &^ 3
	propertiesBytes = (12 + 16 + 1 + 1 + 3) &^ 3
	importBytes     = 4 + locationBytes + propertiesBytes
	eventBytes      = importBytes + 8 // enum state and source_id
)

type readQuery func(code uint32, in, out []byte) (uint32, error)

func listsEmpty(query readQuery) bool {
	// A single record fits. More records return an error and count as busy.
	var in [4]byte
	var current [importBytes]byte
	binary.LittleEndian.PutUint32(in[:], importBytes)
	n, err := query(getImported, in[:], current[:])
	if err != nil || n != 4 || binary.LittleEndian.Uint32(current[:]) != importBytes {
		return false
	}
	// The library writes two UTF-16 NULs for an empty list. A missing value
	// is also explicitly empty in userspace/libusbip/src/persistent.cpp:177.
	saved := [4]byte{1, 1, 1, 1}
	n, err = query(getPersistent, nil, saved[:])
	return n == 0 && errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		err == nil && n == 4 && saved == [4]byte{}
}

func ioQuery(h windows.Handle) readQuery {
	return func(code uint32, in, out []byte) (uint32, error) {
		if code != getImported && code != getPersistent {
			return 0, windows.ERROR_INVALID_PARAMETER
		}
		event, e := windows.CreateEvent(nil, 1, 0, nil)
		if e != nil {
			return 0, e
		}
		defer windows.CloseHandle(event)
		ov := &windows.Overlapped{HEvent: event}
		var keep runtime.Pinner
		keep.Pin(ov)
		keep.Pin(&out[0])
		defer keep.Unpin()
		if len(in) > 0 {
			keep.Pin(&in[0])
		}
		var n uint32
		e = windows.DeviceIoControl(h, code, unsafe.SliceData(in), uint32(len(in)), &out[0], uint32(len(out)), &n, ov)
		if e == windows.ERROR_IO_PENDING {
			status, err := windows.WaitForSingleObject(event, 450)
			if err != nil || status != windows.WAIT_OBJECT_0 {
				windows.CancelIoEx(h, ov)
				windows.GetOverlappedResult(h, ov, &n, true)
				return 0, windows.ERROR_OPERATION_ABORTED
			}
			e = windows.GetOverlappedResult(h, ov, &n, true)
		}
		return n, e
	}
}

// One USB 3.0 root hub is expected. Refuse all extra children, including
// pending or failed enumerations that may no longer be on the port list.
func emptyHub(node windows.DEVINST) bool {
	if getChild.Find() != nil || getSibling.Find() != nil {
		return false
	}
	var hub, extra windows.DEVINST
	result, _, _ := getChild.Call(uintptr(unsafe.Pointer(&hub)), uintptr(node), 0)
	if result != 0 || !strings.HasPrefix(deviceID(hub), "USB\\ROOT_HUB30\\") {
		return false
	}
	var flags, problem uint32
	if windows.CM_Get_DevNode_Status(&flags, &problem, hub, 0) != nil || powerState(flags, problem, true) != "enabled" {
		return false
	}
	for _, proc := range []*windows.LazyProc{getSibling, getChild} {
		result, _, _ = proc.Call(uintptr(unsafe.Pointer(&extra)), uintptr(hub), 0)
		if result != uintptr(windows.CR_NO_SUCH_DEVNODE) {
			return false
		}
	}
	return true
}

// ReadFile subscribes to port transitions such as connecting, plugged and
// disconnecting. A new handle replays occupied ports. Any event means busy.
// No event is not proof of exclusivity: a request started before the first
// read may still be pending. Never act on shared installations.
func observe(h windows.Handle, sample func() bool) bool {
	event, e := windows.CreateEvent(nil, 1, 0, nil)
	if e != nil {
		return false
	}
	defer windows.CloseHandle(event)
	ov := &windows.Overlapped{HEvent: event}
	buf := new([eventBytes]byte)
	var keep runtime.Pinner
	keep.Pin(buf)
	keep.Pin(ov)
	defer keep.Unpin()
	var n uint32
	if windows.ReadFile(h, buf[:], &n, ov) != windows.ERROR_IO_PENDING {
		return false
	}
	empty := sample()
	status, e := windows.WaitForSingleObject(event, 180)
	quiet := empty && e == nil && status == uint32(windows.WAIT_TIMEOUT) && sample()
	// Cancel only our own pending notification and drain the completion
	// before releasing the pinned memory, even if a concurrent event won.
	cancelled := windows.CancelIoEx(h, ov) == nil
	end := windows.GetOverlappedResult(h, ov, &n, true)
	return quiet && cancelled && end == windows.ERROR_OPERATION_ABORTED
}

// A settings probe must not deny a concurrent open, even briefly.
func probeIdle(id string) bool {
	c := readController()
	return validInstance(id) && c.id == id && inspectIdle(c, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
}

func quiet(c controller) bool { return inspectIdle(c, 0) }

func inspectIdle(c controller, share uint32) bool {
	if c.state != "enabled" || !interfaceName(c.id, c.link) || !emptyHub(c.node) {
		return false
	}
	name, err := windows.UTF16PtrFromString(c.link)
	if err != nil {
		return false
	}
	// Only dedicated transitions request no sharing. The driver may not
	// enforce it, so this is not a substitute for dedicated use.
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, share, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return false
	}
	ok := observe(h, func() bool { return readController() == c && emptyHub(c.node) && listsEmpty(ioQuery(h)) })
	return windows.CloseHandle(h) == nil && ok
}
