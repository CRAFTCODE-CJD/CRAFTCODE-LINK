//go:build play_web_qa

package main

import (
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestLocalOmniboxDesktop(t *testing.T) {
	runLocalChromeDesktop(t, "TestLocalOmniboxPage")
	runLocalChromeDesktop(t, "TestLocalOmniboxCancel")
}

func TestLocalOmniboxPage(t *testing.T) {
	runIsolatedChrome(t, true, func(p isolatedForm, log func(string, ...any)) { p.testSearch(t, log, false) })
}

func TestLocalOmniboxCancel(t *testing.T) {
	runIsolatedChrome(t, false, func(p isolatedForm, log func(string, ...any)) { p.testSearch(t, log, true) })
}

// Observe a document replacement without reading any title, URL, text or value.
func (p isolatedForm) document() *automation {
	var doc *automation
	p.walk(time.Now().Add(2*time.Second), func(node *automation) bool {
		if !node.equals(elementProcess, p.target.owner.Process) || !node.equals(elementRole, uiDocument) || !node.equals(elementOffscreen, 0) {
			return false
		}
		syscall.SyscallN(node.table[1], uintptr(unsafe.Pointer(node))) // AddRef for CompareElements
		doc = node
		return true
	})
	return doc
}

func (p isolatedForm) testSearch(t *testing.T, log func(string, ...any), cancel bool) {
	s := p.target
	tr := turn{target: s, mode: "both", text: true, addressBar: true}
	defer tr.release()
	to := s.root()
	var downs, ups, chars int
	send := func(r recipient, code, a, b uintptr, release bool) delivery {
		if r != to || !s.valid() || s.active() || !s.isChrome() {
			return refused
		}
		if a == 13 {
			switch code {
			case 0x100:
				downs++
			case 0x101:
				ups++
			case 0x102:
				chars++
			}
		}
		var result uintptr
		if ok, _, _ := message.Call(to.window, code, a, b, 0x23, 100, uintptr(unsafe.Pointer(&result))); ok != 0 {
			return delivered
		}
		return refused
	}
	var longest time.Duration
	check := func(action webAction, want bool) bool {
		time.Sleep(80 * time.Millisecond)
		valid := false
		p.walk(time.Now().Add(2*time.Second), func(node *automation) bool {
			if node.attribute(30012) != "OmniboxViewViews" || !node.flag(elementHasFocus) || !node.equals(elementProcess, s.owner.Process) {
				return false
			}
			q := webRequest{target: s, action: action, expires: time.Now().Add(90 * time.Millisecond)}
			if p.walker.chromeSearchBox(q, node) || p.walker.route(q, node) != webDenied {
				return true
			}
			q.allowChromeSearch = true
			q.expires = time.Now()
			if p.walker.route(q, node) != webDenied {
				return true
			}
			start := time.Now()
			q.expires = start.Add(90 * time.Millisecond)
			got := p.walker.route(q, node)
			elapsed := time.Since(start)
			longest = max(longest, elapsed)
			valid = ((want && got == webChromeSearch) || (!want && got == webDenied)) && elapsed < 90*time.Millisecond
			return true
		})
		return valid
	}
	var ready bool
	for i := 0; i < 15; i++ {
		if p.walk(time.Now().Add(time.Second), func(node *automation) bool {
			return node.attribute(30012) == "OmniboxViewViews" && node.attribute(30011) == "view_1012"
		}) {
			ready = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready || cancel && (!check(webText, false) || !check(webEnter, false)) {
		log("ordinary address not blocked or absent")
		t.FailNow()
	}
	time.Sleep(500 * time.Millisecond)
	scenario := searchFromPage
	if cancel {
		scenario = searchFromNewTab
	}
	if !p.activateSearch(log, &tr, send, scenario) || !check(webText, true) || !check(webKey, false) || !check(webPoint, false) || !check(webEnterConfirm, false) {
		log("activation failed")
		t.FailNow()
	}
	if cancel {
		// Local host exits keyword mode. The normal address field remains focused.
		if send(to, 0x100, 8, 0x000e0001, false) != delivered || send(to, 0x101, 8, 0xc00e0001, true) != delivered || !check(webText, false) || !check(webEnter, false) {
			log("cancellation failed")
			t.FailNow()
		}
		if send(to, 0x102, 'я', 1, false) != delivered || !p.activateSearch(log, &tr, send, searchWhileEditing) {
			log("activation while editing")
			t.FailNow()
		}
		log("PASS denied after local cancellation and while editing")
		log("PASS")
		return
	}
	submit := func(c rune) bool {
		action := webText
		if c == '\r' {
			action = webEnter
		}
		if !check(action, true) {
			return false
		}
		tr.begin(150 * time.Millisecond)
		state, ok := tr.submitSearchInput(to, int(c), send)
		return ok && state != "text-unavailable"
	}
	for _, ch := range "тест я\bё" {
		if !submit(ch) {
			log("typing failed")
			t.FailNow()
		}
	}
	prior := p.document()
	if prior == nil {
		log("new tab missing")
		t.FailNow()
	}
	defer prior.release()
	if !submit('\r') || downs != 1 || ups != 1 || chars != 0 {
		log("Expected one Enter key pair and no WM_CHAR for Enter")
		t.FailNow()
	}
	// The attempted search must replace the initial tab, even though its
	// destination is blocked by both the local proxy and the DNS rules.
	for i := 0; i < 30; i++ {
		time.Sleep(100 * time.Millisecond)
		current := p.document()
		changed := current != nil && !p.client.sameElement(prior, current)
		current.release()
		if changed {
			time.Sleep(500 * time.Millisecond)
			if !p.activateSearch(log, &tr, send, searchFromPage) {
				log("repeat failed")
				t.FailNow()
			}
			if !submit('я') || !submit('\r') || downs != 2 || ups != 2 || chars != 0 {
				log("repeat search failed")
				t.FailNow()
			}
			log("PASS isolated search navigation, longest check %d us", longest.Microseconds())
			log("PASS")
			return
		}
	}
	log("no replacement")
	t.FailNow()
}

type searchScenario uint8

const (
	searchFromPage searchScenario = iota
	searchFromNewTab
	searchWhileEditing
)

// An isolated desktop doesn't own the system input cursor. Use only its
// known browser subtree to derive and verify the edit's own client point.
func (p isolatedForm) activateSearch(log func(string, ...any), tr *turn, send dispatch, scenario searchScenario) bool {
	s := p.target
	to := s.root()
	var field *automation
	if !p.walk(time.Now().Add(2*time.Second), func(node *automation) bool {
		if node.attribute(30011) != "view_1012" || node.attribute(30012) != "OmniboxViewViews" || !node.equals(elementProcess, s.owner.Process) {
			return false
		}
		syscall.SyscallN(node.table[1], uintptr(unsafe.Pointer(node)))
		field = node
		return true
	}) {
		log("no field")
		return false
	}
	defer field.release()
	var bounds rect
	origin, ok := clientScreen(to.window, 0, true)
	if !ok || !field.ok(43, uintptr(unsafe.Pointer(&bounds))) {
		return false
	}
	x := (bounds.left+bounds.right)/2 - int32(origin)
	y := (bounds.top+bounds.bottom)/2 - int32(uint64(origin)>>32)
	if x < 1 || x > 32767 || y < 1 || y > 32767 {
		return false
	}
	point := uintptr(x) | uintptr(y)<<16
	q := webRequest{target: s, action: webSearchClick, point: point, expires: time.Now().Add(90 * time.Millisecond)}
	if p.walker.route(q, field) != webDenied {
		log("accepted without permission")
		return false
	}
	q.allowChromeSearch = true
	q.point = 0
	if p.walker.route(q, field) != webDenied {
		log("accepted toolbar edge")
		return false
	}
	// The production turn must never send events on an inactive desktop.
	g, ok := pointerGeometryFor(to.window, false, windowsMetrics)
	if !ok || s.active() {
		return false
	}
	u, v := int(x)*65535/g.width, int(y)*65535/g.height
	if !tr.apply([]int{1, u, v}) || tr.held != 0 || tr.browser != nil || !tr.apply([]int{0, u, v}) {
		log("accepted inactive desktop")
		return false
	}
	if !field.flag(elementHasFocus) {
		q.action = webSearchActivate
		q.point = point
		q.expires = time.Now().Add(90 * time.Millisecond)
		if p.walker.route(q, field) != webDenied {
			log("accepted without focus")
			return false
		}
	}
	tr.begin(150 * time.Millisecond)
	start := time.Now()
	q.action = webSearchClick
	q.point = point
	q.expires = time.Now().Add(90 * time.Millisecond)
	if p.walker.route(q, field) != webChromeSearch {
		log("edit click denied")
		return false
	}
	var downs, ups, markers int
	observe := func(to recipient, code, a, b uintptr, release bool) delivery {
		switch code {
		case 0x201:
			downs++
		case 0x202:
			ups++
		case 0x102:
			if a != '?' {
				return refused
			}
			markers++
		default:
			return refused
		}
		return send(to, code, a, b, release)
	}
	sent := tr.searchClick(to, point, observe, func() bool {
		q.action = webSearchActivate
		q.expires = time.Now().Add(90 * time.Millisecond)
		return p.walker.route(q, field) == webChromeSearch
	})
	elapsed := time.Since(start)
	if !sent || tr.held != 0 || downs != 1 || ups != 1 || markers > 1 || !field.flag(elementHasFocus) {
		log("invalid click sequence")
		return false
	}
	tr.filterButtons(0, true)
	if scenario == searchWhileEditing {
		q.action = webText
		q.expires = time.Now().Add(90 * time.Millisecond)
		return markers == 0 && !field.emptyOrFullySelected() && p.walker.route(q, field) == webDenied
	}
	if markers == 0 {
		// Chrome can represent a genuinely empty field by a virtual
		// character. When this is ambiguous only a local host can opt in.
		if scenario != searchFromNewTab || field.emptyOrFullySelected() || send(to, 0x102, '?', 1, false) != delivered {
			log("activation denied")
			return false
		}
		log("PASS ambiguous new tab required local activation")
	}
	q.action = webSearchActivate
	q.expires = time.Now().Add(90 * time.Millisecond)
	if p.walker.route(q, field) != webDenied {
		log("duplicate activation accepted")
		return false
	}
	q.action = webText
	q.expires = time.Now().Add(90 * time.Millisecond)
	if p.walker.route(q, field) != webChromeSearch {
		log("keyword absent after activation")
		return false
	}
	log("PASS click and activation decision %d us", elapsed.Microseconds())
	return true
}
