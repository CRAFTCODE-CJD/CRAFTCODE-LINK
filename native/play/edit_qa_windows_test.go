//go:build play_edit_qa

// Opt-in Win32 integration test. The windows are created and destroyed on
// a private, non-interactive desktop. Never switch desktops or send global input.
package main

import (
	"fmt"
	"os"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"craftcode.link/loopback/target"
	"golang.org/x/sys/windows"
)

func TestLocalEditDesktop(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	kernel := syscall.NewLazyDLL("kernel32.dll")
	tid, _, _ := kernel.NewProc("GetCurrentThreadId").Call()
	old, _, _ := user32.NewProc("GetThreadDesktop").Call(tid)
	if old == 0 {
		t.Fatal("cannot identify test thread desktop")
	}
	label, _ := syscall.UTF16PtrFromString(fmt.Sprintf("LinkLocalEdit%d%d", os.Getpid(), time.Now().UnixNano()))
	desk, _, err := user32.NewProc("CreateDesktopW").Call(uintptr(unsafe.Pointer(label)), 0, 0, 0, 0xc3, 0)
	if desk == 0 {
		t.Fatal(err)
	}
	defer user32.NewProc("CloseDesktop").Call(desk)
	setDesktop := user32.NewProc("SetThreadDesktop")
	if ok, _, e := setDesktop.Call(desk); ok == 0 {
		t.Fatal(e)
	}
	defer func() {
		if ok, _, e := setDesktop.Call(old); ok == 0 {
			t.Error("cannot restore test thread desktop", e)
		}
	}()
	verify, _, _ := user32.NewProc("GetThreadDesktop").Call(tid)
	if verify != desk || verify == old {
		t.Fatal("test desktop not isolated")
	}
	instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
	class := "LINK.PlayEditTest"
	name, _ := syscall.UTF16PtrFromString(class)
	wc := struct {
		style                              uint32
		proc                               uintptr
		classExtra, windowExtra            int32
		instance, icon, cursor, background uintptr
		menu, class                        *uint16
	}{proc: user32.NewProc("DefWindowProcW").Addr(), instance: instance, class: name}
	if atom, _, e := user32.NewProc("RegisterClassW").Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
		t.Fatal(e)
	}
	defer user32.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(name)), instance)
	create := func(typ string, style, parent uintptr) uintptr {
		t.Helper()
		n, _ := syscall.UTF16PtrFromString(typ)
		w, _, e := user32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(n)), 0, style, 0, 0, 320, 160, parent, 0, instance, 0)
		if w == 0 {
			t.Fatal("create", typ, e)
		}
		return w
	}
	root := create(class, 0x90000000, 0) // WS_POPUP | WS_VISIBLE
	defer user32.NewProc("DestroyWindow").Call(root)
	user32.NewProc("SetActiveWindow").Call(root)
	// Identify intentionally refuses our own process. Supply the known
	// identity of this test's window and retain the actual HWND checks.
	handle, e := syscall.OpenProcess(0x100000, false, uint32(os.Getpid()))
	if e != nil {
		t.Fatal(e)
	}
	defer syscall.CloseHandle(handle)
	s := surface{target.Owner{Window: uint32(root), Process: uint32(os.Getpid()), Thread: uint32(tid)}, handle, class}
	if !s.valid() || s.active() {
		t.Fatal("unexpected foreground state")
	}
	// The separate desktop is never the user's foreground. Emulate only
	// that query using the private thread's own active window.
	previous := foreground
	defer func() { foreground = previous }()
	foreground = user32.NewProc("GetActiveWindow")
	if !s.active() {
		t.Fatal("private window not active locally")
	}
	for _, spec := range []struct{ class, dll string }{
		{"Edit", ""}, {"RichEdit20W", "riched20.dll"}, {"RICHEDIT50W", "msftedit.dll"},
	} {
		if spec.dll != "" {
			lib, e := windows.LoadLibraryEx(spec.dll, 0, windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
			if e != nil {
				t.Fatal(e)
			}
			defer windows.FreeLibrary(lib)
		}
		testEditCommands(t, s, spec.class, create)
	}
}

func testEditCommands(t *testing.T, s surface, class string, create func(string, uintptr, uintptr) uintptr) {
	t.Helper()
	const child = 0x50000000
	const multiline = 0x4 // ES_MULTILINE
	for _, tc := range []struct {
		style   uintptr
		allowed bool
	}{
		{multiline | 0x1000, true}, // ES_WANTRETURN
		{multiline, true},
		{0, true},                  // Enter should have no effect on a single-line field
		{0x20, false},              // ES_PASSWORD
		{multiline | 0x800, false}, // ES_READONLY
	} {
		w := create(class, child|tc.style, uintptr(s.owner.Window))
		defer user32.NewProc("DestroyWindow").Call(w)
		user32.NewProc("SetFocus").Call(w)
		if to, ok := s.focused(); !ok || to.window != w {
			t.Fatal(class, "focus")
		}
		tr := turn{target: s, mode: "both"}
		if _, ok := tr.single([]int{typeCharacter, 'x'}); ok {
			t.Fatal(class, "typing without permission")
		}
		tr.text = true
		for i, step := range []struct {
			key  int
			want string
		}{
			{'Я', "Я"}, {' ', "Я "}, {' ', "Я  "}, {'ё', "Я  ё"},
			{'x', "Я  ёx"}, {'\b', "Я  ё"}, {'\r', "Я  ё\n"}, {'Z', "Я  ё\nZ"},
			{'Ё', "Я  ё\nZЁ"}, {'\b', "Я  ё\nZ"},
		} {
			status, ok := tr.single([]int{typeCharacter, step.key})
			var data [64]uint16
			user32.NewProc("GetWindowTextW").Call(w, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)))
			got := strings.ReplaceAll(syscall.UTF16ToString(data[:]), "\r\n", "\n")
			want := step.want
			if !tc.allowed {
				want = ""
			} else if tc.style&multiline == 0 {
				want = strings.ReplaceAll(want, "\n", "")
			}
			if !ok || tr.textBlocked == tc.allowed || got != want || tr.backspace.window != 0 || tr.returnKey.window != 0 {
				t.Errorf("%s style=%x step %d command=%d ok=%v status=%q got %q want %q", class, tc.style, i, step.key, ok, status, got, want)
			}
		}
		if !tr.release() {
			t.Error("could not release fixture")
		}
	}
}
