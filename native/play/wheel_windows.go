package main

import (
	"runtime"
	"unsafe"
)

// WM_MOUSEWHEEL is the exception to WM_MOUSE* client coordinates. Its
// lParam is signed 16-bit screen pixels, computed locally after hit-testing.
// UI Automation instead accepts a 32-bit physical POINT on Windows x64/arm64.
func packedPoint(x, y int32, physical bool) (uintptr, bool) {
	if physical {
		if unsafe.Sizeof(uintptr(0)) != 8 {
			return 0, false
		}
		return uintptr(uint64(uint32(x)) | uint64(uint32(y))<<32), true
	}
	if x < -32768 || y < -32768 || x > 32767 || y > 32767 {
		return 0, false
	}
	return uintptr(uint16(x)) | uintptr(uint16(y))<<16, true
}

func clientScreen(window, point uintptr, physical bool) (uintptr, bool) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	context := windowsMetrics.awareness(window)
	if context == 0 {
		return 0, false
	}
	previous := windowsMetrics.set(context)
	if previous == 0 {
		return 0, false
	}
	defer windowsMetrics.set(previous)
	p := struct{ x, y int32 }{int32(point & 0xffff), int32(point >> 16)}
	if ok, _, _ := clientOrigin.Call(window, uintptr(unsafe.Pointer(&p))); ok == 0 {
		return 0, false
	}
	if physical {
		// In the target DPI context ClientToScreen may return logical screen
		// coordinates. Ask Windows to convert them for this monitor.
		if logicalToPhysical.Find() != nil {
			return 0, false
		}
		if ok, _, _ := logicalToPhysical.Call(window, uintptr(unsafe.Pointer(&p))); ok == 0 {
			return 0, false
		}
	}
	return packedPoint(p.x, p.y, physical)
}

var logicalToPhysical = user32.NewProc("LogicalToPhysicalPointForPerMonitorDPI")

func (t *turn) scroll(direction, x, y int) bool {
	if t.held&3 != 0 {
		return true
	} // no extra input during a drag
	g, ok := pointerGeometryFor(uintptr(t.target.owner.Window), t.windowFrame, windowsMetrics)
	if !ok {
		return false
	}
	point, inside := g.mapPoint(x, y)
	if !inside {
		return true
	}
	to, point, inside := t.target.recipientAt(point)
	if !inside || !t.browserAllows(webPoint, point) {
		return true
	}
	screen, ok := clientScreen(to.window, point, false)
	if !ok {
		return true
	}
	delta := uintptr(uint16(direction*120)) << 16
	return t.emit(to, 0x20a, delta, screen, false) != refused
}
