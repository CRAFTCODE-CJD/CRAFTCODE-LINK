package main

import (
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

var (
	windowDPI      = user32.NewProc("GetWindowDpiAwarenessContext")
	clientOrigin   = user32.NewProc("ClientToScreen")
	frameBounds    = sync.OnceValue(func() *syscall.LazyProc { return systemProcedure("dwmapi.dll", "DwmGetWindowAttribute") })
	windowsMetrics = pointerMetrics{
		awareness: func(window uintptr) uintptr {
			if windowDPI.Find() != nil {
				return 0
			}
			ctx, _, _ := windowDPI.Call(window)
			return ctx
		},
		set: func(context uintptr) uintptr {
			if dpiContext.Find() != nil {
				return 0
			}
			old, _, _ := dpiContext.Call(context)
			return old
		},
		client: func(window uintptr) (rect, bool) {
			var r rect
			status, _, _ := clientRect.Call(window, uintptr(unsafe.Pointer(&r)))
			return r, status != 0
		},
		frame: func(window uintptr) (rect, int32, int32, bool) {
			var frame rect
			var point struct{ x, y int32 }
			dwm := frameBounds()
			if dwm == nil {
				return rect{}, 0, 0, false
			}
			const extendedFrameBounds = 9 // DWMWA_EXTENDED_FRAME_BOUNDS, physical pixels
			hr, _, _ := dwm.Call(window, extendedFrameBounds, uintptr(unsafe.Pointer(&frame)), unsafe.Sizeof(frame))
			if hr != 0 {
				return rect{}, 0, 0, false
			}
			ok, _, _ := clientOrigin.Call(window, uintptr(unsafe.Pointer(&point)))
			return frame, point.x, point.y, ok != 0
		},
	}
)

type pointerMetrics struct {
	awareness func(uintptr) uintptr
	set       func(uintptr) uintptr
	client    func(uintptr) (rect, bool)
	frame     func(uintptr) (rect, int32, int32, bool)
}

type pointerGeometry struct {
	width, height                        int // WM_MOUSE* units local to the selected game
	frameWidth, frameHeight              int
	left, top, clientWidth, clientHeight int // client inside visible frame, physical pixels
}

func validClient(r rect) bool {
	return r.left == 0 && r.top == 0 && r.right >= 2 && r.bottom >= 2 && r.right <= 32767 && r.bottom <= 32767
}

// GetClientRect may be virtualized for the calling thread. Measure in the
// target window's own DPI context, not the helper's or the primary monitor's.
// A full-frame fallback also needs physical coordinates relative to the
// visible DWM frame. Never send absolute window/desktop positions to peers.
func pointerGeometryFor(window uintptr, full bool, api pointerMetrics) (g pointerGeometry, ok bool) {
	if window == 0 {
		return g, false
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	context := api.awareness(window)
	if context == 0 {
		return g, false
	}
	previous := api.set(context)
	if previous == 0 {
		return g, false
	}
	defer func() {
		if api.set(previous) == 0 {
			ok = false
		}
	}()
	logical, read := api.client(window)
	if !read || !validClient(logical) {
		return g, false
	}
	g.width, g.height = int(logical.right), int(logical.bottom)
	if !full {
		return g, true
	}

	const perMonitorV2 = ^uintptr(3)
	if api.set(perMonitorV2) == 0 {
		return g, false
	}
	physical, read := api.client(window)
	if !read || !validClient(physical) {
		return g, false
	}
	frame, x, y, read := api.frame(window)
	if !read {
		return g, false
	}
	// Bounds on secondary monitors may be negative. Widen before subtracting.
	w, h := int64(frame.right)-int64(frame.left), int64(frame.bottom)-int64(frame.top)
	left, top := int64(x)-int64(frame.left), int64(y)-int64(frame.top)
	if w < 2 || h < 2 || w > 32767 || h > 32767 || left >= w || top >= h || left+int64(physical.right) <= 0 || top+int64(physical.bottom) <= 0 {
		return g, false
	}
	g.frameWidth, g.frameHeight = int(w), int(h)
	g.left, g.top = int(left), int(top)
	g.clientWidth, g.clientHeight = int(physical.right), int(physical.bottom)
	return g, true
}

// Invert round(pixel / extent * 65535) at the guest. Add only half a
// wire unit to absorb its rounding error. Half a full pixel could turn
// a fractional position on the title bar into a click inside the game.
func normalizedPixel(value, extent int) int { return min(extent-1, (value*extent+extent/2)/65535) }

func (g pointerGeometry) mapPoint(u, v int) (uintptr, bool) {
	if u < 0 || u > 65535 || v < 0 || v > 65535 || g.width < 2 || g.height < 2 {
		return 0, false
	}
	x, y := normalizedPixel(u, g.width), normalizedPixel(v, g.height)
	if g.frameWidth != 0 {
		px := normalizedPixel(u, g.frameWidth) - g.left
		py := normalizedPixel(v, g.frameHeight) - g.top
		if px < 0 || px >= g.clientWidth || py < 0 || py >= g.clientHeight {
			return 0, false
		}
		x, y = px*g.width/g.clientWidth, py*g.height/g.clientHeight
	}
	return uintptr(x | y<<16), true
}

func systemProcedure(library, name string) *syscall.LazyProc {
	var sys [512]uint16
	size, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&sys[0])), uintptr(len(sys)))
	if size == 0 || size >= uintptr(len(sys)) {
		return nil
	}
	dll := syscall.NewLazyDLL(filepath.Join(syscall.UTF16ToString(sys[:size]), library))
	proc := dll.NewProc(name)
	if proc.Find() != nil {
		return nil
	}
	return proc
}
