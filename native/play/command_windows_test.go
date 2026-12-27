package main

import (
	"strings"
	"testing"
	"time"
)

func TestOneShotCommandsSeparatedFromHeldMasks(t *testing.T) {
	for _, mode := range []string{"pointer", "actions", "both", "pad"} {
		for _, text := range []bool{false, true} {
			tr := turn{mode: mode, text: text}
			if tr.commandAllowed([]int{1024}) != (mode == "actions" || mode == "both") {
				t.Fatal(mode)
			}
			for _, r := range []rune("Az ~!?9ёЁПример\b\r") {
				if tr.commandAllowed([]int{2048, int(r)}) != (mode == "both" && text) {
					t.Fatal(mode, text)
				}
			}
			for _, invalid := range [][]int{nil, {0}, {27}, {1024, 0}, {1024, 0, 0}, {2048, 0, 0}, {2048, -1}, {2048, 9}, {2048, 10}, {2048, 27}, {2048, 127}, {2048, 128}, {2048, 0x202e}, {2048, 0xd800}, {2048, 0x1f320}} {
				if tr.commandAllowed(invalid) {
					t.Fatal("unexpected command", invalid)
				}
			}
			if tr.apply([]int{1024, 0, 0}) || tr.apply([]int{2048, 0, 0}) {
				t.Fatal("command masqueraded as held mask")
			}
		}
	}
}

func TestMouseDownAndUpKeepChildAndPosition(t *testing.T) {
	child := recipient{window: 22, class: "Button"}
	other := recipient{window: 23, class: "Button"}
	const point = 48 | 2<<16
	state := turn{pos: point}
	state.begin(150 * time.Millisecond)
	for bit := 0; bit < 2; bit++ {
		count := 0
		send := func(to recipient, code, a, b uintptr, up bool) delivery {
			count++
			want := uintptr(0x201 + 3*bit)
			flags := uintptr(1 << bit)
			if up {
				want++
				flags = 0
			}
			if to != child || code != want || a != flags || b != point {
				t.Fatal("wrong receiver, button, flags or coordinates")
			}
			return delivered
		}
		if !state.transition(bit, true, child, send) || !state.transition(bit, false, other, send) || count != 2 || state.held != 0 {
			t.Fatal("unbalanced mouse delivery")
		}
	}
}

func TestTextRequiresSeparateConfirmedGrant(t *testing.T) {
	if acceptsLineBreak(0) || acceptsLineBreak(0x40001000) || !acceptsLineBreak(0x40000004) {
		t.Fatal("only multiline controls accept a text line break")
	}
	setup := `{"mode":"both","slot":2,"confirm":true,"text":true,"windowFrame":true}` + "\n"
	if s, ok := parseSetup([]byte(setup)); !ok || !s.Text || !s.WindowFrame {
		t.Fatal("explicit text request")
	}
	for _, line := range []string{
		strings.Replace(setup, "both", "pointer", 1),
		`{"mode":"actions","slot":2,"confirm":true,"text":true}`,
		strings.Replace(setup, "true", "false", 1),
		`{"mode":"both","slot":2,"text":true}`,
		`{"mode":"seats","slot":2,"confirm":true,"text":true}`,
	} {
		if _, ok := parseSetup([]byte(line)); ok {
			t.Fatal("accepted", line)
		}
	}
	var tr turn
	if tr.textStatus(false) != "text-unavailable" || tr.textStatus(false) != "" || tr.textStatus(true) != "text-ready" || tr.textStatus(true) != "" {
		t.Fatal("status flood")
	}
}

func TestAllowedRootAndTextTargets(t *testing.T) {
	for _, name := range []string{"Notepad", "Chrome_WidgetWin_1", "CustomGameMain", "LINK.PlayTest", "UnityWndClass", "Engine"} {
		if !allowedTop(name, 0, 0x10000000, 0, 0) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"", "Edit", "Button", "#32770", "#32768", "CabinetWClass", "Progman", "ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "Shell_TrayWnd", "Windows.UI.Core.CoreWindow"} {
		if allowedTop(name, 0, 0x10000000, 0, 0) {
			t.Fatal(name)
		}
	}
	for _, v := range [][4]uintptr{{1, 1, 0, 0}, {0, 0, 0, 0}, {0, 0x40000000, 0, 0}, {0, 1, 0x80, 0}, {0, 1, 0x8000000, 0}, {0, 1, 0, 17}} {
		if allowedTop("App", v[0], v[1], v[2], uint32(v[3])) {
			t.Fatal(v)
		}
	}
	const child = 0x40000000
	for _, name := range []string{"EDIT", "RichEdit20W", "RichEdit50W", "RichEditD2DPT"} {
		if !textControl(name, child, true) || textControl(name, child|0x20, true) || textControl(name, child|0x800, true) || textControl(name, child, false) || textControl(name, 0, true) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"Chrome_RenderWidgetHostHWND", "Chrome_WidgetWin_1", "Button", "Notepad", "ConsoleWindowClass", "WebView"} {
		if textControl(name, child, true) {
			t.Fatal(name)
		}
	}
}

func TestEscStaysAtChosenReceiverAndDoesNotHold(t *testing.T) {
	t1 := turn{held: 16, deadline: time.Now().Add(time.Second)}
	target := recipient{17, "App"}
	count := 0
	send := func(to recipient, code, a, b uintptr, release bool) delivery {
		count++
		if to != target || a != 27 || count == 1 && (release || code != 0x100 || b != 0x10001) || count == 2 && (!release || code != 0x101 || b != 0xc0010001) {
			t.Fatal("wrong Esc delivery")
		}
		if count == 1 {
			return late
		}
		return delivered
	}
	if !t1.tap(target, send) || t1.escape.window != 0 || count != 2 || t1.held != 16 {
		t.Fatal("Esc repeated or held")
	}
	if t1.tap(target, func(recipient, uintptr, uintptr, uintptr, bool) delivery { return refused }) {
		t.Fatal("unconfirmed Esc")
	}
}

func TestLateInputDoesNotRepeatPressOrRedirectRelease(t *testing.T) {
	t1 := turn{deadline: time.Now().Add(time.Second)}
	original := recipient{17, "Edit"}
	other := recipient{18, "Edit"}
	presses, ups := 0, 0
	send := func(to recipient, code, a, b uintptr, release bool) delivery {
		if to != original || a != 0x27 {
			t.Fatal("redirected")
		}
		if release {
			ups++
			if ups == 1 {
				return late
			}
			return delivered
		}
		presses++
		return late
	}
	if !t1.transition(4, true, original, send) || t1.held != 16 {
		t.Fatal("late press untracked")
	}
	if !t1.transition(4, false, other, send) || t1.held != 0 || presses != 1 || ups != 2 {
		t.Fatal("release path")
	}
}

func TestBrowserLineBreakChecksSameFieldAndReleases(t *testing.T) {
	target := recipient{18, "Chrome_WidgetWin_1"}
	for _, tc := range []struct {
		name                 string
		press, char, release delivery
		same, sent, closed   bool
		want                 string
	}{
		{"accepted", delivered, delivered, delivered, true, true, true, "d?cu"},
		{"blocked", refused, delivered, delivered, true, false, true, "d"},
		{"changed field", delivered, delivered, delivered, false, false, true, "d?u"},
		{"delayed press", late, delivered, delivered, true, false, true, "du"},
		{"delayed character", delivered, late, delivered, true, false, true, "d?cu"},
		{"delayed release", delivered, delivered, late, true, false, false, "d?cuu"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := turn{held: 4}
			tr.begin(100 * time.Millisecond)
			var steps string
			send := func(to recipient, msg, code, param uintptr, release bool) delivery {
				if to != target || code != 0x0d || param&0x3fffffff != 0x001c0001 || release != (msg == 0x101) {
					t.Fatal("wrong message destination or key")
				}
				switch msg {
				case 0x100:
					steps += "d"
					return tc.press
				case 0x102:
					steps += "c"
					return tc.char
				case 0x101:
					steps += "u"
					return tc.release
				default:
					t.Fatal("unexpected message")
					return refused
				}
			}
			state, ok := tr.browserLineBreak(target, send, func() bool { steps += "?"; return tc.same })
			if ok != tc.closed || (tr.returnKey.window == 0) != tc.closed || (state == "") != tc.sent || tr.held != 4 || steps != tc.want {
				t.Fatalf("unexpected result %q %v %q", state, ok, steps)
			}
		})
	}
}
