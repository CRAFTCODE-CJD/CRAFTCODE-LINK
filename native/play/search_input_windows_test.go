package main

import (
	"strings"
	"testing"
	"time"
)

func TestChromeSearchGrant(t *testing.T) {
	request := "{\"mode\":\"both\",\"slot\":2,\"confirm\":true,\"windowFrame\":true,\"text\":true,\"addressBar\":true}\n"
	if s, ok := parseSetup([]byte(request)); !ok || !s.AddressBar || !s.Text || !s.Confirm {
		t.Fatal("missing explicit Chrome search grant")
	}
	for _, field := range []string{"confirm", "text", "addressBar"} {
		if _, ok := parseSetup([]byte(strings.Replace(request, "\""+field+"\":true", "\""+field+"\":false", 1))); ok {
			t.Fatalf("accepted disabled %s", field)
		}
	}
	for _, v := range []string{
		" " + request,
		strings.Replace(request, "\"text\":true,", "", 1),
		strings.Replace(request, "both", "actions", 1),
		strings.Replace(request, "both", "pointer", 1),
		strings.Replace(request, "addressBar", "AddressBar", 1),
		strings.Replace(request, "addressBar", "addressBar\":true,\"addressBar", 1),
		strings.Replace(request, "addressBar\":true", "addressBar\":null", 1),
	} {
		if _, ok := parseSetup([]byte(v)); ok {
			t.Fatal("bad grant accepted")
		}
	}
	for _, kind := range []string{"both", "actions", "pointer", "xbox"} {
		for _, text := range []bool{false, true} {
			for _, address := range []bool{false, true} {
				tr := turn{mode: kind, text: text, addressBar: address}
				for _, action := range []webAction{webText, webPoint, webKey, webEnter, webEnterConfirm, webSearchClick, webSearchActivate} {
					if tr.searchPermitted(action) != (address && text && kind == "both" && (action == webEnter || action == webText || action == webSearchClick || action == webSearchActivate)) {
						t.Fatal("grant scope")
					}
					if tr.webDestination(action, 0) != webDenied {
						t.Fatal("inactive window")
					}
				}
			}
		}
	}
	for mask := 0; mask <= 1023; mask++ {
		if heldMask(mask, false) != mask || heldMask(mask, true) != mask&^192 {
			t.Fatal("held text keys")
		}
	}
}

func TestChromeSearchPress(t *testing.T) {
	tr := turn{mode: "both", text: true, addressBar: true}
	tr.target.class = "Chrome_WidgetWin_1"
	tr.target.owner.Window = 88
	to := tr.target.root()
	calls := []uintptr{}
	send := func(r recipient, m, key, arg uintptr, release bool) delivery {
		if r != to || release != (m == 0x101) {
			t.Fatal("unscoped message")
		}
		if m == 0x102 {
			if key < 32 {
				t.Fatal("unexpected character")
			}
		} else if (m != 0x100 && m != 0x101) || (key != 8 && key != 13) {
			t.Fatal("unexpected key")
		}
		calls = append(calls, key)
		return delivered
	}
	press := func(c rune, want int) {
		n := len(calls)
		tr.begin(150 * time.Millisecond)
		_, ok := tr.submitSearchInput(to, int(c), send)
		if !ok || len(calls)-n != want || tr.textBlocked != (want == 0) {
			t.Fatalf("unexpected search result for U+%04X", c)
		}
	}
	for _, c := range "\r\b \n\t\x1b:/\\@.?#%<>=,+" {
		press(c, 0)
	}
	for _, c := range "Я ё1" {
		press(c, 1)
	}
	press('\b', 2)
	press('\r', 2)
	press('\r', 0)
	press('\b', 0)
	press('t', 1)
	press('\b', 2)
	press('\b', 0)
	press('\r', 0)
	press('w', 1)
	tr.search.expires = time.Time{}
	press('\r', 0)
	press('q', 1)
	tr.addressBar = false
	press('a', 0)
	press('\r', 0)
	tr.addressBar = true
	press('\r', 0)
	press('x', 1)
	press(':', 0)
	press('\r', 0)
	for i := 0; i < 160; i++ {
		press('a', 1)
	}
	press('t', 0)
	press('\r', 0)
}

func TestSearchClickScopeAndDelivery(t *testing.T) {
	for _, test := range []struct {
		name            string
		press, release  delivery
		verify, success bool
		want            string
	}{
		{"verified", delivered, delivered, true, true, "duv?"},
		{"focus changed", delivered, delivered, false, true, "duv"},
		{"blocked", refused, delivered, true, true, "d"},
		{"late", late, delivered, true, true, "du"},
		{"release failed", delivered, refused, true, false, "du"},
		{"release timed out", delivered, late, true, false, "duu"},
	} {
		t.Run(test.name, func(t *testing.T) {
			tr := turn{addressBar: true, mode: "both", text: true}
			tr.target.owner.Window = 88
			to := tr.target.root()
			const point = 0x200030
			var log string
			send := func(r recipient, code, key, arg uintptr, up bool) delivery {
				if r != to {
					t.Fatal("wrong window")
				}
				switch {
				case code == 0x201 && key == 1 && arg == point && !up:
					log += "d"
					return test.press
				case code == 0x202 && key == 0 && arg == point && up:
					log += "u"
					return test.release
				case code == 0x102 && key == '?' && arg == 1 && !up:
					log += "?"
					return delivered
				default:
					t.Fatal("unexpected message")
					return refused
				}
			}
			check := func() bool { log += "v"; return test.verify }
			tr.begin(150 * time.Millisecond)
			if tr.searchClick(to, point, send, check) != test.success || log != test.want || (tr.held != 0) == test.success {
				t.Fatal(log, tr.held)
			}
			// A repeated report, including movement back over the page, must
			// not be able to start a second press before button-up.
			tr.searchClick(to, point, send, check)
			if log != test.want || tr.filterButtons(1, true) != 0 {
				t.Fatal("drag or replay")
			}
			if !test.success && tr.pressed[0] != to {
				t.Fatal("lost release recipient")
			}
			tr.filterButtons(0, true)
			tr.addressBar = false
			tr.searchClick(to, point, send, check)
			tr.addressBar = true
			tr.filterButtons(0, true)
			tr.searchClick(recipient{window: 77}, point, send, check)
			if log != test.want {
				t.Fatal("unauthorized click")
			}
		})
	}
}
