package main

// All routing starts at the selected HWND. Never search the desktop or
// choose another application's foreground control.
import (
	"runtime"
	"strings"
	"unsafe"
)

var (
	getStyle       = user32.NewProc("GetWindowLongW")
	enabled        = user32.NewProc("IsWindowEnabled")
	affinity       = user32.NewProc("GetWindowDisplayAffinity")
	threadUI       = user32.NewProc("GetGUIThreadInfo")
	childAtPoint   = user32.NewProc("ChildWindowFromPointEx")
	screenToClient = user32.NewProc("ScreenToClient")
	isChild        = user32.NewProc("IsChild")
	windowThread   = user32.NewProc("GetWindowThreadProcessId")
	isUnicode      = user32.NewProc("IsWindowUnicode")
)

const (
	styleIndex   = ^uintptr(15)
	exStyleIndex = ^uintptr(19)
)

func protectedClass(name string) bool {
	name = strings.ToLower(name)
	if name == "" || strings.HasPrefix(name, "#") || strings.HasPrefix(name, "windows.ui.") {
		return true
	}
	switch name {
	case "progman", "workerw", "cabinetwclass", "explorewclass", "shell_traywnd", "shell_secondarytraywnd", "shelldll_defview",
		"consolewindowclass", "cascadia_hosting_window_class", "pseudoconsolewindow", "virtualconsoleclass",
		"applicationframewindow", "taskmanagerwindow", "multitaskingviewframe", "credential dialog xaml host",
		"credential dialog host", "sysshadow", "tooltips_class32", "comboboxlistbox", "combolbox", "ime", "msctfime ui",
		"tapplication", "windows.security.credentials.ui.credentialpicker":
		return true
	}
	return false
}

func allowedTop(name string, owner, style, exStyle uintptr, protection uint32) bool {
	if owner != 0 || style == 0 || style&0x40000000 != 0 || exStyle&(0x80|0x08000000|0x20) != 0 || protection != 0 || protectedClass(name) {
		return false
	}
	switch strings.ToLower(name) {
	case "edit", "richedit", "richedit20a", "richedit20w", "richedit50w", "button", "combobox", "static", "listbox", "scrollbar", "syslistview32", "systreeview32":
		return false
	}
	return true
}

func (s surface) permitted() bool {
	root := uintptr(s.owner.Window)
	owner, _, _ := getWindow.Call(root, 4) // GW_OWNER; dialogs and auxiliary popups cannot inherit a grant.
	style, _, _ := getStyle.Call(root, styleIndex)
	extra, _, _ := getStyle.Call(root, exStyleIndex)
	var protection uint32
	// Non-layered windows may not implement the query. A protected or
	// indeterminate layered surface must never be remotely controlled.
	if affinity.Find() != nil {
		return false
	}
	ok, _, _ := affinity.Call(root, uintptr(unsafe.Pointer(&protection)))
	return (ok != 0 || extra&0x80000 == 0) && allowedTop(s.class, owner, style, extra, protection)
}

type guiFocus struct {
	size, flags                               uint32
	active, focus, capture, menu, move, caret uintptr
	area                                      rect
}

func (s surface) currentUI() (guiFocus, bool) {
	var state guiFocus
	state.size = uint32(unsafe.Sizeof(state))
	ok, _, _ := threadUI.Call(uintptr(s.owner.Thread), uintptr(unsafe.Pointer(&state)))
	return state, ok != 0 && state.active == uintptr(s.owner.Window) && state.flags&0x1e == 0 && state.menu == 0 && state.move == 0
}

type recipient struct {
	window uintptr
	class  string
}

func (s surface) root() recipient { return recipient{uintptr(s.owner.Window), s.class} }

func (s surface) ownsChild(window uintptr) bool {
	if window == 0 || window == 0xffff {
		return false
	}
	var pid uint32
	tid, _, _ := windowThread.Call(window, uintptr(unsafe.Pointer(&pid)))
	if pid != s.owner.Process || uint32(tid) != s.owner.Thread {
		return false
	}
	same, _, _ := isChild.Call(uintptr(s.owner.Window), window)
	return same != 0
}

// A child gets events only while it belongs to the same selected top-level
// window, process and UI thread. Remember the original control for key-up.
func (r recipient) valid(s surface, release bool) bool {
	if r.window == 0 || r.window == 0xffff || protectedClass(r.class) || !s.valid() {
		return false
	}
	if r.window != uintptr(s.owner.Window) {
		if !s.ownsChild(r.window) || nameOf(r.window) != r.class {
			return false
		}
	} else if r.class != s.class {
		return false
	}
	if release {
		return true
	}
	shown, _, _ := visible.Call(r.window)
	usable, _, _ := enabled.Call(r.window)
	return shown != 0 && usable != 0 && s.active()
}

func (s surface) focused() (recipient, bool) {
	ui, ok := s.currentUI()
	if !ok {
		return recipient{}, false
	}
	if ui.focus == 0 || ui.focus == uintptr(s.owner.Window) {
		return s.root(), s.active()
	}
	if !s.ownsChild(ui.focus) {
		return recipient{}, false
	}
	r := recipient{ui.focus, nameOf(ui.focus)}
	// Chromium's accessibility HWND is not a second input target.
	// Route Aura messages to the selected root, only after the web
	// document gate has identified the corresponding control.
	if isBrowserSurface(s.class) {
		return s.root(), r.class == "Chrome_RenderWidgetHostHWND" && r.valid(s, false)
	}
	return r, r.valid(s, false)
}

func textControl(class string, style uintptr, unicode bool) bool {
	if !unicode || style&0x40000000 == 0 || style&(0x20|0x800) != 0 {
		return false
	} // WS_CHILD, ES_PASSWORD, ES_READONLY
	switch strings.ToLower(class) {
	case "edit", "richedit20w", "richedit50w", "richedit60w", "richeditd2dpt":
		return true
	}
	return false
}
func (r recipient) acceptsText(s surface) bool {
	if r.window == uintptr(s.owner.Window) || !r.valid(s, false) {
		return false
	}
	style, _, _ := getStyle.Call(r.window, styleIndex)
	unicode, _, _ := isUnicode.Call(r.window)
	return textControl(r.class, style, unicode != 0)
}

// POINT by value is a single 64-bit parameter on Windows x64/ARM64.
func childAt(parent uintptr, x, y int32) uintptr {
	const skipInvisible = 1
	if unsafe.Sizeof(uintptr(0)) == 4 {
		child, _, _ := childAtPoint.Call(parent, uintptr(x), uintptr(y), skipInvisible)
		return child
	}
	child, _, _ := childAtPoint.Call(parent, uintptr(uint64(uint32(x))|uint64(uint32(y))<<32), skipInvisible)
	return child
}

func (s surface) recipientAt(point uintptr) (recipient, uintptr, bool) {
	root := uintptr(s.owner.Window)
	if _, ok := s.currentUI(); !ok {
		return recipient{}, 0, false
	}
	if isBrowserSurface(s.class) {
		return s.root(), point, s.active()
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ctx := windowsMetrics.awareness(root)
	if ctx == 0 {
		return recipient{}, 0, false
	}
	prev := windowsMetrics.set(ctx)
	if prev == 0 {
		return recipient{}, 0, false
	}
	defer windowsMetrics.set(prev)
	r := s.root()
	p := struct{ x, y int32 }{int32(point & 0xffff), int32(point >> 16)}
	for depth := 0; depth < 12; depth++ {
		child := childAt(r.window, p.x, p.y)
		if child == 0 {
			return recipient{}, 0, false
		}
		if child == r.window {
			return r, uintptr(p.x) | uintptr(p.y)<<16, true
		}
		if !s.ownsChild(child) {
			return recipient{}, 0, false
		}
		next := recipient{child, nameOf(child)}
		if !next.valid(s, false) {
			return recipient{}, 0, false
		}
		ok, _, _ := clientOrigin.Call(r.window, uintptr(unsafe.Pointer(&p)))
		if ok == 0 {
			return recipient{}, 0, false
		}
		ok, _, _ = screenToClient.Call(child, uintptr(unsafe.Pointer(&p)))
		c, read := windowsMetrics.client(child)
		if !read || !validClient(c) || ok == 0 || p.x < 0 || p.y < 0 || p.x >= c.right || p.y >= c.bottom {
			return recipient{}, 0, false
		}
		r = next
	}
	return recipient{}, 0, false
}
