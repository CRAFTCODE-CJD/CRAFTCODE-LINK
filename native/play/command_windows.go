package main

import (
	"strings"
	"time"
	"unsafe"
)

// These are distinct, non-repeating commands. They are never accepted as
// part of a held state or a virtual-key code chosen by a remote peer.
const (
	tapEscape     = 1024
	typeCharacter = 2048
	wheelStep     = 4096
)

func (t *turn) commandAllowed(f []int) bool {
	if len(f) == 4 {
		return (t.mode == "pointer" || t.mode == "both") && f[0] == wheelStep &&
			(f[1] == 1 || f[1] == -1) && f[2] >= 0 && f[2] <= 65535 && f[3] >= 0 && f[3] <= 65535
	}
	if t.mode != "actions" && t.mode != "both" {
		return false
	}
	if len(f) == 1 {
		return f[0] == tapEscape
	}
	if len(f) != 2 || f[0] != typeCharacter || !t.text || t.mode != "both" {
		return false
	}
	c := f[1]
	return c == '\b' || c == '\r' || c >= 0x20 && c <= 0x7e || c >= 0x410 && c <= 0x44f || c == 0x401 || c == 0x451
}

// A native editor's Enter is a line break. Browser search fields have
// their own, separate, explicitly scoped Enter check.
func acceptsLineBreak(style uintptr) bool {
	const multiline = 0x0004 // ES_MULTILINE
	return style&multiline != 0
}

func (t *turn) tap(to recipient, send dispatch) bool {
	return t.tapOnce(to, send, &t.escape, 0x1b, 0x00010001)
}

// Releases always belong to the original recipient, even on focus loss.
func (t *turn) tapOnce(to recipient, send dispatch, pending *recipient, code, param uintptr) bool {
	*pending = to
	result := send(to, 0x100, code, param, false)
	if result == refused {
		*pending = recipient{}
		return false
	}
	if !t.up(send, to, 0x101, code, param|0xc0000000) {
		return false
	}
	*pending = recipient{}
	return true
}

// RichEdit handles deletion and line breaks on keydown, unlike the classic
// Edit control. Never follow a successful tap with a second WM_CHAR.
func (t *turn) editingKey(to recipient, key int) (string, bool) {
	var pending *recipient
	var code, param uintptr
	switch key {
	case '\b':
		pending, code, param = &t.backspace, 0x08, 0x000e0001
	case '\r':
		pending, code, param = &t.returnKey, 0x0d, 0x001c0001
	default:
		return "", false
	}
	sent := t.tapOnce(to, t.emit, pending, code, param)
	return t.textStatus(sent), pending.window == 0
}

// Chromium needs a paired key event and the translated character. A web
// page may move focus on keydown. Recheck the original document element
// before writing, and release the key even when focus has changed.
func (t *turn) browserLineBreak(to recipient, send dispatch, confirm func() bool) (string, bool) {
	const param = 0x001c0001
	t.returnKey = to
	down := send(to, 0x100, 0x0d, param, false)
	if down == refused {
		t.returnKey = recipient{}
		return t.textStatus(false), true
	}
	sent := down == delivered && confirm() && send(to, 0x102, '\r', param, false) == delivered
	if !t.up(send, to, 0x101, 0x0d, param|0xc0000000) {
		return t.textStatus(false), false
	}
	t.returnKey = recipient{}
	return t.textStatus(sent), true
}

func (t *turn) textStatus(sent bool) string {
	if t.textBlocked == !sent {
		return ""
	}
	t.textBlocked = !sent
	if sent {
		return "text-ready"
	}
	return "text-unavailable"
}

func (t *turn) single(f []int) (string, bool) {
	if !t.commandAllowed(f) {
		return "", false
	}
	t.begin(150 * time.Millisecond)
	if f[0] != typeCharacter {
		t.search = searchInput{}
	}
	if f[0] == wheelStep {
		return "", t.scroll(f[1], f[2], f[3])
	}
	to, focused := t.target.focused()
	if f[0] == tapEscape {
		if !t.browserAllows(webKey, 0) {
			return "", true
		}
		return "", focused && t.tap(to, t.emit)
	}
	if isBrowserSurface(t.target.class) {
		// Browser chrome and HTML fields share an HWND. A native class or
		// an unmasked root alone can never authorize a character.
		if !focused || to != t.target.root() {
			t.search = searchInput{}
			return t.textStatus(false), true
		}
		action := webText
		if f[1] == '\r' {
			action = webEnter
		}
		zone := t.webDestination(action, 0)
		if zone == webChromeSearch {
			return t.submitSearchInput(to, f[1], t.emit)
		}
		t.search = searchInput{}
		if zone != webPage {
			return t.textStatus(false), true
		}
		if f[1] == '\r' {
			return t.browserLineBreak(to, t.emit, func() bool {
				return t.browserAllows(webEnterConfirm, 0)
			})
		}
		if f[1] == '\b' {
			return t.editingKey(to, f[1])
		}
		return t.textStatus(t.emit(to, 0x102, uintptr(f[1]), 1, false) == delivered), true
	}
	// For native controls query only the masking flag, never field contents.
	// No clipboard or key translation.
	if !focused || !to.acceptsText(t.target) {
		return t.textStatus(false), true
	}
	var passwordMask uintptr
	ok, _, _ := message.Call(to.window, 0xd2, 0, 0, 0x23, 40, uintptr(unsafe.Pointer(&passwordMask))) // EM_GETPASSWORDCHAR
	if ok == 0 || passwordMask != 0 {
		return t.textStatus(false), true
	}
	same, focused := t.target.focused()
	if !focused || same != to || !to.acceptsText(t.target) {
		return t.textStatus(false), true
	}
	if f[1] == '\r' {
		style, _, _ := getStyle.Call(to.window, styleIndex)
		if !acceptsLineBreak(style) {
			return "", true
		}
	}
	if (f[1] == '\r' || f[1] == '\b') && !strings.EqualFold(to.class, "Edit") {
		return t.editingKey(to, f[1])
	}
	result := t.emit(to, 0x102, uintptr(f[1]), 1, false) // WM_CHAR
	return t.textStatus(result == delivered), true
}
