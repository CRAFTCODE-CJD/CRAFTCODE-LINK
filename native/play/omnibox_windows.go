package main

import (
	"syscall"
	"time"
	"unsafe"
)

func (w *automation) chromeSearchBox(q webRequest, item *automation) bool {
	return (q.action == webText || q.action == webEnter) && w.omnibox(q, item)
}

func (w *automation) chromeSearchClick(q webRequest, item *automation) bool {
	return q.action == webSearchClick && w.omnibox(q, item)
}

func (w *automation) chromeSearchActivate(q webRequest, item *automation) bool {
	return q.action == webSearchActivate && w.omnibox(q, item)
}

// Only called with the host's additional permission for Chrome search.
// Match the native address bar all the way to the exact selected HWND.
// Neither a web document nor another toolbar can substitute for this path.
func (w *automation) omnibox(q webRequest, item *automation) bool {
	if !q.allowChromeSearch || item == nil || w == nil || !time.Now().Before(q.expires) {
		return false
	}
	s := q.target
	hwnd := uintptr(s.owner.Window)
	current := func() bool {
		ui, ok := s.currentUI()
		return ok && s.valid() && (q.action == webSearchClick || ui.focus == hwnd && item.flag(elementHasFocus))
	}
	if !s.isChrome() || !current() || !item.flag(elementEnabled) || !item.equals(elementOffscreen, 0) ||
		!item.equals(elementRole, uiEdit) || !item.textField(webText) || item.attribute(30011) != "view_1012" ||
		item.attribute(30101) != "textbox" {
		return false
	}
	path := [...]struct {
		role  uint32
		class string
	}{
		{uiEdit, "OmniboxViewViews"},
		{50026, "LocationBarView"},
		{50021, "ToolbarView"},
		{50033, "TopContainerView"},
		{50033, "BrowserView"},
		{50033, "BrowserFrameViewWin"},
		{50033, "NonClientView"},
		{50033, "BrowserRootView"},
		{50032, "Chrome_WidgetWin_1"},
	}
	node := item
	var location *automation
	for i, expected := range path {
		var handle uintptr
		if !time.Now().Before(q.expires) || !node.equals(elementProcess, s.owner.Process) ||
			!node.equals(elementRole, expected.role) || node.attribute(30012) != expected.class ||
			!node.ok(elementWindow, uintptr(unsafe.Pointer(&handle))) {
			return false
		}
		if i == len(path)-1 {
			if handle != hwnd || node.attribute(30024) != "Win32" || location == nil || !time.Now().Before(q.expires) {
				return false
			}
			switch q.action {
			case webSearchClick, webSearchActivate:
				if !item.omniboxPoint(q, location) {
					return false
				}
				if q.action == webSearchActivate && (!w.keywordMatches(q, location, false) || !item.emptyOrFullySelected()) {
					return false
				}
			case webText, webEnter:
				if !w.keywordMatches(q, location, true) {
					return false
				}
			default:
				return false
			}
			return current() && time.Now().Before(q.expires)
		}
		if handle != 0 || node.attribute(30024) != "Chrome" {
			return false
		}
		if expected.class == "LocationBarView" {
			location = node
		}
		if expected.class == "ToolbarView" && node.attribute(30011) != "view_1000" {
			return false
		}
		var parent *automation
		if !w.ok(3, uintptr(unsafe.Pointer(node)), uintptr(unsafe.Pointer(&parent))) || parent == nil {
			return false
		}
		defer parent.release()
		node = parent
	}
	return false
}

// A point comes from a 16-bit client-coordinate pair on the approved root.
// Check it against both current physical rectangles, excluding their borders.
func (item *automation) omniboxPoint(q webRequest, location *automation) bool {
	if q.point&^uintptr(0x7fff7fff) != 0 {
		return false
	}
	point, ok := clientScreen(uintptr(q.target.owner.Window), q.point, true)
	if !ok {
		return false
	}
	x, y := int32(point), int32(uint64(point)>>32)
	for _, control := range [...]*automation{item, location} {
		var bounds rect
		if !control.ok(43, uintptr(unsafe.Pointer(&bounds))) || x <= bounds.left || x >= bounds.right ||
			y <= bounds.top || y >= bounds.bottom {
			return false
		}
	}
	return true
}

// Use only UI Automation's range identity and endpoint comparisons. No
// text getter, selection changes, URL, clipboard or keyboard accelerators.
func (item *automation) emptyOrFullySelected() bool {
	const textPattern = 10014
	patternID := syscall.GUID{Data1: 0x32eba289, Data2: 0x3583, Data3: 0x42c9, Data4: [8]byte{0x9c, 0x59, 0x3b, 0x6d, 0x9a, 0x1e, 0x9b, 0x6a}}
	var pattern, document, selection, selected *automation
	if !item.ok(14, textPattern, uintptr(unsafe.Pointer(&patternID)), uintptr(unsafe.Pointer(&pattern))) || pattern == nil {
		return false
	}
	defer pattern.release()
	if !pattern.ok(7, uintptr(unsafe.Pointer(&document))) || document == nil {
		return false
	}
	defer document.release()
	var distance int32
	if !document.ok(5, 0, uintptr(unsafe.Pointer(document)), 1, uintptr(unsafe.Pointer(&distance))) {
		return false
	}
	if distance == 0 {
		return true
	}
	if !pattern.ok(5, uintptr(unsafe.Pointer(&selection))) || selection == nil {
		return false
	}
	defer selection.release()
	if !selection.equals(3, 1) || !selection.ok(4, 0, uintptr(unsafe.Pointer(&selected))) || selected == nil {
		return false
	}
	defer selected.release()
	var same int32
	return document.ok(4, uintptr(unsafe.Pointer(selected)), uintptr(unsafe.Pointer(&same))) && same != 0
}

func (w *automation) keywordMatches(q webRequest, location *automation, active bool) bool {
	// RawView also contains the *hidden* keyword button when typing a
	// normal URL. Chrome reports it enabled and on-screen even then.
	// CurrentIsControlElement must be true on this exact sibling.
	const isControlElementProperty, boundingRectangle = 30016, 43
	var child *automation
	if location == nil || !time.Now().Before(q.expires) || !w.ok(4, uintptr(unsafe.Pointer(location)), uintptr(unsafe.Pointer(&child))) {
		return false
	}
	for i := 0; child != nil && i < 24 && time.Now().Before(q.expires); i++ {
		if child.attribute(30012) == "SelectedKeywordView" {
			defer child.release()
			var handle uintptr
			if !child.equals(elementProcess, q.target.owner.Process) || !child.equals(elementRole, 50000) ||
				!child.ok(elementWindow, uintptr(unsafe.Pointer(&handle))) || handle != 0 ||
				child.attribute(30024) != "Chrome" || child.attribute(30101) != "button" ||
				!child.explicitBool(isControlElementProperty, active) {
				return false
			}
			if !active {
				return true
			}
			var bar, button rect
			return child.flag(elementEnabled) && child.equals(elementOffscreen, 0) &&
				child.ok(boundingRectangle, uintptr(unsafe.Pointer(&button))) &&
				location.ok(boundingRectangle, uintptr(unsafe.Pointer(&bar))) &&
				max(button.left, bar.left) < min(button.right, bar.right) &&
				max(button.top, bar.top) < min(button.bottom, bar.bottom)
		}
		var next *automation
		ok := w.ok(6, uintptr(unsafe.Pointer(child)), uintptr(unsafe.Pointer(&next)))
		child.release()
		if !ok {
			return false
		}
		child = next
	}
	child.release()
	return false
}
