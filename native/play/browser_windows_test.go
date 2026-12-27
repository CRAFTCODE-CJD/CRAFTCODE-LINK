package main

import (
	"runtime"
	"testing"
	"time"
)

func TestWebControlScope(t *testing.T) {
	for _, name := range []string{"Chrome_WidgetWin_1", "Chrome_WidgetWin_0", "MozillaWindowClass", "MozillaDialogClass"} {
		if !isBrowserSurface(name) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"Edit", "FakeChrome_WidgetWin_1", "Chrome_RenderWidgetHostHWND", "Game", ""} {
		if isBrowserSurface(name) {
			t.Fatal(name)
		}
	}
	for _, mode := range []string{"actions", "pad", "pointer", "both", ""} {
		for _, text := range []bool{false, true} {
			tr := turn{mode: mode, text: text}
			if tr.commandAllowed([]int{2048, 8}) != (mode == "both" && text) {
				t.Fatal(mode, text)
			}
			for _, step := range []int{-1, 1} {
				if tr.commandAllowed([]int{4096, step, 0, 65535}) != (mode == "pointer" || mode == "both") {
					t.Fatal(mode, text)
				}
			}
			for _, v := range [][]int{{4096, 1}, {4096, 0, 0, 0}, {4096, 2, 2, 3}, {4096, -2, 0, 0}, {4096, 1, -1, 0}, {4096, -1, 0, 65536}, {4096, 1, 1, 1, 1}, {2048, 8, 1, 1}, {2048, 9}, {2048, 10}} {
				if tr.commandAllowed(v) {
					t.Fatal(v)
				}
			}
		}
	}
	// A stale browser must not start a provider or route events elsewhere.
	tr := turn{target: surface{class: "Chrome_WidgetWin_1"}}
	for _, action := range []webAction{webText, webPoint, webKey, webEnter, webEnterConfirm} {
		if tr.browserAllows(action, 0) || tr.browser != nil {
			t.Fatal(action)
		}
	}
}

func TestExplicitWebMultiline(t *testing.T) {
	for _, value := range []string{"multiline=true", "required=false;multiline=true;readonly=false"} {
		if !explicitMultiline(value) {
			t.Fatal("explicit multiline rejected")
		}
	}
	for _, value := range []string{"", "multiline", "multiline=false", "ismultiline=true",
		"multiline=trueXYZ", "multiline=true;multiline=true", "multiline=true;multiline=false",
		"multiline=false;multiline=true", "label=multiline=true", "label=foo\\;multiline=true",
		"multiline=true\x00;readonly=false"} {
		if explicitMultiline(value) {
			t.Fatal("ambiguous multiline accepted")
		}
	}
}

func TestSignedWheelCoordinates(t *testing.T) {
	for _, p := range [][2]int32{{0, 0}, {-1, 4}, {-32768, 32767}, {32767, -32768}, {-1920, -1080}, {-32769, 1}, {32768, 3}, {9, -65536}} {
		x, y := p[0], p[1]
		v, ok := packedPoint(x, y, false)
		if ok != (x >= -32768 && x <= 32767 && y >= -32768 && y <= 32767) || ok && (int32(int16(v)) != x || int32(int16(v>>16)) != y) {
			t.Fatal(p, v)
		}
		v, ok = packedPoint(x, y, true)
		if !ok || int32(v) != x || int32(v>>32) != y {
			t.Fatal(p, v)
		}
	}
}

func TestPairedBrowserBackspace(t *testing.T) {
	tr := turn{}
	tr.begin(150 * time.Millisecond)
	target := recipient{22, "Chrome_WidgetWin_1"}
	var attempts int
	emit := func(to recipient, message, key, param uintptr, release bool) delivery {
		attempts++
		if to != target || key != 8 || release != (attempts > 1) || (!release && (message != 0x100 || param != 0x000e0001)) || (release && (message != 0x101 || param != 0xc00e0001)) {
			t.Fatal("invalid Backspace")
		}
		if attempts <= 2 {
			return late
		}
		return delivered
	}
	if !tr.tapOnce(target, emit, &tr.backspace, 0x08, 0x000e0001) || tr.backspace.window != 0 || attempts != 3 {
		t.Fatal("Backspace lost release or replayed a press")
	}
	refuse := func(recipient, uintptr, uintptr, uintptr, bool) delivery { return refused }
	if tr.tapOnce(target, refuse, &tr.backspace, 0x08, 0x000e0001) || tr.backspace.window != 0 {
		t.Fatal("blocked key was queued")
	}
}

func TestLocalAutomationInitialization(t *testing.T) {
	// Create only the local client. Do not query any user's focus or windows.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	client, cleanup := startAutomation()
	if cleanup != nil {
		defer cleanup()
	}
	if client == nil {
		t.Fatal("Windows UI Automation client is unavailable")
	}
}
