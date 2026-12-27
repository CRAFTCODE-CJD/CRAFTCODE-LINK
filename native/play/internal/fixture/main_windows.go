// Isolated opt-in test game. Never built into the application or installer.
// Only reports its own marker position and button state.
package main

import (
	"bufio"
	"fmt"
	"os"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var (
	ui         = syscall.NewLazyDLL("user32.dll")
	kernel     = syscall.NewLazyDLL("kernel32.dll")
	gdi        = syscall.NewLazyDLL("gdi32.dll")
	mainWindow uintptr
	qhd        = os.Getenv("LINK_QA_PLAY_QHD") == "1"
	scroll     = os.Getenv("LINK_QA_PLAY_SCROLL") == "1"
	background = os.Getenv("LINK_QA_PLAY_BACKGROUND") == "1"
	marker     = 1
	held       int
	clicks     int
)

// Like syscall.LazyProc.Call, keep Go pointers stable through Win32 callbacks.
//
//go:uintptrescapes
func u(fn string, args ...uintptr) uintptr { v, _, _ := ui.NewProc(fn).Call(args...); return v }
func paintBox(dc uintptr, area [4]int32, rgb uintptr) {
	if qhd {
		for i, v := range area {
			if i%2 == 0 {
				area[i] = v * 2560 / 480
			} else {
				area[i] = v * 1440 / 264
			}
		}
	}
	b, _, _ := gdi.NewProc("CreateSolidBrush").Call(rgb)
	u("FillRect", dc, uintptr(unsafe.Pointer(&area[0])), b)
	gdi.NewProc("DeleteObject").Call(b)
}
func draw(w uintptr) {
	dc := u("GetDC", w)
	defer u("ReleaseDC", w, dc)
	paintBox(dc, [4]int32{0, 0, 480, 264}, 0x241811)
	for i := 0; i < 5; i++ {
		x := int32(12 + i*92)
		color := uintptr(0x392c1f)
		if i == marker {
			color = 0xc9d862
			if held != 0 {
				color = 0x5caaff
			}
		}
		paintBox(dc, [4]int32{x, 64, x + 84, 192}, color)
	}
	paintBox(dc, [4]int32{12, 212, int32(16 + clicks%10*46), 221}, 0xd8bc90)
	if scroll && qhd {
		moveScene(dc)
	}
}

// A deterministic moving scene on both sides of the marker row. Keep
// the readback points untouched so the guest measures the real input path.
var scenery, bitmap, original uintptr
var copyPixels = gdi.NewProc("BitBlt")

func moveScene(dc uintptr) {
	if scenery == 0 {
		scenery, _, _ = gdi.NewProc("CreateCompatibleDC").Call(dc)
		bitmap, _, _ = gdi.NewProc("CreateCompatibleBitmap").Call(dc, 5120, 1440)
		original, _, _ = gdi.NewProc("SelectObject").Call(scenery, bitmap)
		for y := int32(0); y < 264; y += 6 {
			for x := int32(0); x < 480; x += 8 {
				seed := uint32((y+1)*480 + x)
				color := uintptr((seed*2654435761^seed<<14)&0x7f7f7f) + 0x202020
				paintBox(scenery, [4]int32{x, y, x + 8, y + 6}, color)
				paintBox(scenery, [4]int32{x, y, x + 6, y + 4}, color+0x191919)
			}
		}
		copyPixels.Call(scenery, 2560, 0, 2560, 1440, scenery, 0, 0, 0x00CC0020)
	}
	stamp := time.Now().UnixMilli()
	copyPixels.Call(dc, 0, 0, 2560, 624, scenery, uintptr(stamp*3/8%2560), 0, 0x00CC0020)
	copyPixels.Call(dc, 0, 816, 2560, 624, scenery, uintptr(stamp*3/4%2560), 816, 0x00CC0020)
}
func proc(w, msg, a, b uintptr) uintptr {
	switch msg {
	case 0xf:
		draw(w)
		u("ValidateRect", w, 0)
		return 0
	case 0x201, 0x202, 0x100, 0x101:
		// This fixture counts only messages sent to it synchronously by the
		// game adapter. Never treat desktop input as a remote test command.
		if u("InSendMessageEx", 0)&1 == 0 {
			return u("DefWindowProcW", w, msg, a, b)
		}
		if w != mainWindow {
			fmt.Println("foreign")
			return 0
		}
		switch msg {
		case 0x201:
			held |= 1
			width := 480
			if qhd {
				width = 2560
			}
			marker = int(b&0xffff) * 5 / width
			clicks++
		case 0x202:
			held &^= 1
		case 0x100:
			if a != 0x27 {
				return u("DefWindowProcW", w, msg, a, b)
			}
			held |= 2
			marker = (marker + 1) % 5
		case 0x101:
			if a != 0x27 {
				return u("DefWindowProcW", w, msg, a, b)
			}
			held &^= 2
		}
		draw(w)
		fmt.Println("state", marker, held, clicks)
		return 0
	case 0x8004:
		dc := u("GetDC", w)
		if scroll && qhd {
			moveScene(dc)
			u("ReleaseDC", w, dc)
			return 0
		}
		paintBox(dc, [4]int32{12, 228, 468, 242}, 0x241811)
		left := int32(12 + time.Now().UnixMilli()/16%424)
		paintBox(dc, [4]int32{left, 228, left + 32, 242}, 0x5caaff)
		u("ReleaseDC", w, dc)
		return 0
	case 0x8009:
		// Isolated video trials advance this marker via the child's stdin.
		// Never send keyboard events to the foreground desktop.
		if background && qhd && w == mainWindow {
			marker = (marker + 1) % 5
			draw(w)
			fmt.Println("advanced", marker)
		}
		return 0
	case 0x800a:
		if background && w == mainWindow {
			var bounds [4]int32
			query := syscall.NewLazyDLL("dwmapi.dll").NewProc("DwmGetWindowAttribute")
			if hr, _, _ := query.Call(w, 9, uintptr(unsafe.Pointer(&bounds)), unsafe.Sizeof(bounds)); hr == 0 {
				fmt.Println("frame", bounds[2]-bounds[0], bounds[3]-bounds[1])
			}
		}
		return 0
	case 0x8006:
		// Only the state of this test window. No desktop enumeration.
		var rect [4]int32
		u("GetClientRect", w, uintptr(unsafe.Pointer(&rect[0])))
		fmt.Println("surface", u("IsWindowVisible", w), u("IsIconic", w), rect[2], rect[3])
		return 0
	case 0x8007:
		if background && qhd && w == mainWindow {
			// SWP_NOZORDER | SWP_NOACTIVATE. Never move a different window.
			u("SetWindowPos", w, 0, 24, 24, 1280, 720, 0x14)
			draw(w)
			fmt.Println("resized")
		}
		return 0
	case 0x8008:
		if background && w == mainWindow {
			describeSurface(w)
		}
		return 0
	case 0x8005:
		u("SetWindowPos", w, 0, 24, 24, 2560, 1440, 0x14)
		draw(w)
		fmt.Println("resized")
		return 0
	case 0x8002:
		fmt.Println("rendering")
		time.Sleep(46 * time.Millisecond)
		return 0
	case 0x8003:
		if background {
			u("ShowWindow", w, 4) // SW_SHOWNOACTIVATE
			u("SetWindowPos", w, 1, 0, 0, 0, 0, 0x13)
		} else {
			u("ShowWindow", w, 9)
		}
		fmt.Println("restored")
		return 0
	case 0x8001:
		if background {
			u("ShowWindow", w, 7) // SW_SHOWMINNOACTIVE
		} else {
			u("ShowWindow", w, 6)
		}
		fmt.Println("minimized")
		return 0
	case 0x02:
		if scenery != 0 {
			gdi.NewProc("SelectObject").Call(scenery, original)
			gdi.NewProc("DeleteObject").Call(bitmap)
			gdi.NewProc("DeleteDC").Call(scenery)
		}
		u("PostQuitMessage", 0)
		return 0
	}
	return u("DefWindowProcW", w, msg, a, b)
}

// No window/monitor identifiers, desktop dimensions or positions leave the
// fixture. Distinguish an otherwise visible HWND from a cloaked DWM surface.
func describeSurface(w uintptr) {
	var rect, bounds [4]int32
	var mon struct {
		Size          uint32
		Monitor, Work [4]int32
		Flags         uint32
	}
	mon.Size = uint32(unsafe.Sizeof(mon))
	monitor := u("MonitorFromWindow", w, 0)
	coverage := "none"
	if monitor != 0 && u("GetMonitorInfoW", monitor, uintptr(unsafe.Pointer(&mon))) != 0 &&
		u("GetWindowRect", w, uintptr(unsafe.Pointer(&rect))) != 0 {
		coverage = "partial"
		if rect[0] >= mon.Monitor[0] && rect[1] >= mon.Monitor[1] &&
			rect[2] <= mon.Monitor[2] && rect[3] <= mon.Monitor[3] {
			coverage = "inside"
		}
	}
	var cloak uint32
	query := syscall.NewLazyDLL("dwmapi.dll").NewProc("DwmGetWindowAttribute")
	if hr, _, _ := query.Call(w, 14, uintptr(unsafe.Pointer(&cloak)), unsafe.Sizeof(cloak)); hr != 0 {
		cloak = ^uint32(0)
	}
	hr, _, _ := query.Call(w, 9, uintptr(unsafe.Pointer(&bounds)), unsafe.Sizeof(bounds))
	composed := hr == 0 && bounds[2] > bounds[0] && bounds[3] > bounds[1]
	fmt.Println("composition", coverage, cloak, composed, u("GetForegroundWindow") == w)
}

func main() {
	runtime.LockOSThread()
	if os.Getenv("LINK_QA_GAME") != "1" {
		return
	}
	instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
	name, _ := syscall.UTF16PtrFromString("LINK.PlayTest")
	title, _ := syscall.UTF16PtrFromString("LINK | Five lanes | QA")
	c := struct {
		Style                              uint32
		Proc                               uintptr
		ClassExtra, WindowExtra            int32
		Instance, Icon, Cursor, Background uintptr
		Menu, Class                        *uint16
	}{Proc: syscall.NewCallback(proc), Instance: instance, Class: name, Cursor: u("LoadCursorW", 0, 32512)}
	if u("RegisterClassW", uintptr(unsafe.Pointer(&c))) == 0 {
		panic("register")
	}
	x, y, width, height := uintptr(120), uintptr(110), uintptr(480), uintptr(264)
	if qhd {
		if ui.NewProc("SetThreadDpiAwarenessContext").Find() == nil {
			u("SetThreadDpiAwarenessContext", ^uintptr(3))
		}
		x, y, width, height = 24, 24, 1280, 720
	}
	style, extended := uintptr(0x80000000), uintptr(0) // WS_POPUP
	if os.Getenv("LINK_QA_PLAY_APPWINDOW") == "1" {
		extended = 0x00040000 // expose the borderless test window as an app
	}
	if os.Getenv("LINK_QA_PLAY_WINDOWED") == "1" {
		style, extended = 0x00cf0000, 0x00040000 // WS_OVERLAPPEDWINDOW, WS_EX_APPWINDOW
	}
	mainWindow = u("CreateWindowExW", extended, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)), style, x, y, width, height, 0, 0, instance, 0)
	if mainWindow == 0 {
		panic("window")
	}
	if background {
		// HWND_BOTTOM, SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOMOVE.
		// Never activate or bring this capture-only fixture to the front.
		if u("SetWindowPos", mainWindow, 1, 0, 0, 0, 0, 0x53) == 0 {
			panic("background window")
		}
	} else {
		u("ShowWindow", mainWindow, 5)
	}
	if qhd && os.Getenv("LINK_QA_PLAY_RESIZE") != "1" {
		// First create a visible window, then size the client like a game
		// entering borderless mode on a smaller physical display.
		u("SetWindowPos", mainWindow, 0, 24, 24, 2560, 1440, 0x14)
	}
	u("UpdateWindow", mainWindow)
	if os.Getenv("LINK_QA_PLAY_MOTION") == "1" {
		// Use a 60 Hz producer independent of Windows' coarse WM_TIMER resolution.
		go func(w uintptr) {
			tick := time.NewTicker(time.Second / 60)
			defer tick.Stop()
			for range tick.C {
				if u("PostMessageW", w, 0x8004, 0, 0) == 0 {
					return
				}
			}
		}(mainWindow)
	}
	fmt.Println("window", mainWindow)
	go func(w uintptr) {
		scan := bufio.NewScanner(os.Stdin)
		for scan.Scan() {
			if scan.Text() == "advance" && background && qhd {
				u("PostMessageW", w, 0x8009, 0, 0)
			}
			if scan.Text() == "half" && background && qhd {
				u("PostMessageW", w, 0x8007, 0, 0)
			}
			if scan.Text() == "composition" && background {
				u("PostMessageW", w, 0x8008, 0, 0)
			}
			if scan.Text() == "frame" && background {
				u("PostMessageW", w, 0x800a, 0, 0)
			}
			if scan.Text() == "surface" && background {
				u("PostMessageW", w, 0x8006, 0, 0)
			}
			if scan.Text() == "qhd" && qhd {
				u("PostMessageW", w, 0x8005, 0, 0)
			}
			if scan.Text() == "render" {
				u("PostMessageW", w, 0x8002, 0, 0)
			}
			if scan.Text() == "restore" {
				u("PostMessageW", w, 0x8003, 0, 0)
			}
			if scan.Text() == "minimize" {
				u("PostMessageW", w, 0x8001, 0, 0)
			}
		}
		u("PostMessageW", w, 0x10, 0, 0)
	}(mainWindow)
	lifetime := 2 * time.Minute
	if background && qhd && os.Getenv("LINK_QA_WGC_STEADY") == "1" {
		// One full minute after warm-up, then network changes and outage.
		lifetime += 80 * time.Second
	}
	time.AfterFunc(lifetime, func() { os.Exit(1) })
	var message [8]uintptr
	get, translate, dispatch := ui.NewProc("GetMessageW"), ui.NewProc("TranslateMessage"), ui.NewProc("DispatchMessageW")
	for {
		result, _, _ := get.Call(uintptr(unsafe.Pointer(&message[0])), 0, 0, 0)
		if int32(result) <= 0 {
			break
		}
		translate.Call(uintptr(unsafe.Pointer(&message[0])))
		dispatch.Call(uintptr(unsafe.Pointer(&message[0])))
	}
}
