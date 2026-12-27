package main

import "time"

// Keep no query contents. A guest may contribute a short search phrase
// only while the host's Chrome keyword search is visibly active. Never
// let an empty grant accept a local entry or back out of keyword mode.
type searchInput struct {
	length  int
	expires time.Time
}

func searchLetter(c int) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
		c >= 'А' && c <= 'я' || c == 'ё' || c == 'Ё'
}

func (t *turn) submitSearchInput(to recipient, c int, send dispatch) (string, bool) {
	denied := func() (string, bool) {
		t.search = searchInput{}
		return t.textStatus(false), true
	}
	if !t.searchPermitted(webText) || to != t.target.root() || to.window == 0 {
		return denied()
	}
	if !time.Now().Before(t.search.expires) {
		t.search = searchInput{}
	}
	n := t.search.length
	if c == '\r' || c == '\b' {
		if n == 0 {
			return denied()
		}
		code, param, pending := uintptr(8), uintptr(0x000e0001), &t.backspace
		if c == '\r' {
			code, param, pending = 13, 0x001c0001, &t.returnKey
		}
		t.search = searchInput{}
		sent := t.tapOnce(to, send, pending, code, param)
		if sent && c == '\b' {
			t.search = searchInput{n - 1, time.Now().Add(20 * time.Second)}
		}
		return t.textStatus(sent), pending.window == 0
	}
	// No URL syntax, commands, separators, or new keyword shortcuts.
	if n >= 160 || !searchLetter(c) && !(c == ' ' && n > 0) {
		return denied()
	}
	if send(to, 0x102, uintptr(c), 1, false) != delivered {
		return denied()
	}
	t.search = searchInput{n + 1, time.Now().Add(20 * time.Second)}
	return t.textStatus(true), true
}

// A checked click is one complete tap, never a drag or a double click.
// Only enter keyword mode if the very same field is now focused and
// empty or fully selected. Every subsequent character is checked anew.
func (t *turn) searchClick(to recipient, point uintptr, send dispatch, activate func() bool) bool {
	t.search = searchInput{}
	t.outsideBrowser, t.blockedPoint = true, point
	if t.held != 0 || t.suppressed != 0 || to.window == 0 || to != t.target.root() || !t.searchPermitted(webSearchClick) {
		t.suppressed |= 1
		return true
	}
	t.suppressed |= 1
	t.pointer, t.pos = to, point
	status := send(to, 0x201, 1, point, false)
	if status == refused {
		return true
	}
	t.held, t.pressed[0] = 1, to
	if !t.transition(0, false, to, send) {
		return false
	}
	if status == delivered && activate() {
		send(to, 0x102, '?', 1, false)
	}
	return true
}
