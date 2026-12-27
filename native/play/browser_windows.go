package main

// Browser routing is a deny-only check over the selected HWND. The accessibility
// worker inspects a control's role, owner and protection flags. It cannot
// deliver input, read text, set focus, run page code or follow links.
import (
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

func isBrowserSurface(class string) bool {
	switch strings.ToLower(class) {
	case "chrome_widgetwin_1", "chrome_widgetwin_0", "mozillawindowclass", "mozilladialogclass":
		return true
	}
	return false
}

func (s surface) isChrome() bool {
	return s.class == "Chrome_WidgetWin_1" && strings.EqualFold(selectedApplication(s.handle), "chrome.exe")
}

type webAction uint8

const (
	webPoint webAction = iota
	webKey
	webText
	webEnter
	webEnterConfirm
	webSearchClick
	webSearchActivate
)

const (
	uiComboBox = 50003
	uiEdit     = 50004
	uiDocument = 50030

	// IUIAutomationElement getters. None of these retrieve a field value.
	elementProcess   = 20
	elementRole      = 21
	elementHasFocus  = 26
	elementEnabled   = 28
	elementPassword  = 35
	elementWindow    = 36
	elementOffscreen = 38
)

type webZone uint8

const (
	webDenied webZone = iota
	webPage
	webChromeSearch
)

type webRequest struct {
	action            webAction
	target            surface
	point             uintptr
	expires           time.Time
	reply             chan webZone
	allowChromeSearch bool
}

// At most one outstanding lookup per grant. A delayed or hung provider
// cannot hold up key release or apply a late result to a subsequent click.
type webGuard struct {
	requests chan webRequest
	done     chan struct{}
	stopped  chan struct{}
}

func (t *turn) prepareBrowser() {
	if isBrowserSurface(t.target.class) && t.browser == nil && t.target.active() {
		t.browser = &webGuard{make(chan webRequest), make(chan struct{}), make(chan struct{})}
		go t.browser.serve(t.target)
	}
}

func (t *turn) browserAllows(action webAction, pos uintptr) bool {
	return !isBrowserSurface(t.target.class) || t.webDestination(action, pos) == webPage
}

// A single left click can request search under an explicit local grant.
// No drag, scroll, game key or page Enter can cross into the toolbar.
func (t *turn) searchPermitted(action webAction) bool {
	return t.addressBar && t.mode == "both" && t.text && (action == webText || action == webEnter || action == webSearchClick || action == webSearchActivate)
}

func (t *turn) webDestination(action webAction, pos uintptr) webZone {
	if !t.target.active() {
		return webDenied
	}
	if t.browser == nil {
		t.prepareBrowser()
		if t.browser == nil {
			return webDenied
		}
	}
	budget := min(90*time.Millisecond, time.Until(t.deadline)-5*time.Millisecond)
	if budget <= 0 {
		return webDenied
	}
	q := webRequest{action: action, target: t.target, point: pos, expires: time.Now().Add(budget), reply: make(chan webZone, 1), allowChromeSearch: t.searchPermitted(action)}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case t.browser.requests <- q:
	case <-timer.C:
		return webDenied
	}
	select {
	case zone := <-q.reply:
		if time.Now().Before(q.expires) && t.target.active() && (zone == webPage || zone == webChromeSearch && q.allowChromeSearch) {
			return zone
		}
	case <-timer.C:
	}
	return webDenied
}

// CUIAutomation8 and IUIAutomation2 are part of Windows 8 and later.
// Vtable slots below come from the Windows SDK UIAutomationClient.h.
// Use only the system COM runtime, never load a provider by path from the peer.
var (
	uiaClass = syscall.GUID{Data1: 0xe22ad333, Data2: 0xb25f, Data3: 0x460c, Data4: [8]byte{0x83, 0xd0, 0x05, 0x81, 0x10, 0x73, 0x95, 0xc9}}
	uia2ID   = syscall.GUID{Data1: 0x34723aff, Data2: 0x0c9d, Data3: 0x49d0, Data4: [8]byte{0x98, 0x96, 0x7a, 0xb5, 0x2d, 0xf8, 0xcd, 0x8a}}
	valueID  = syscall.GUID{Data1: 0xa94cd8b1, Data2: 0x0844, Data3: 0x4cd6, Data4: [8]byte{0x9d, 0x2d, 0x64, 0x05, 0x37, 0xab, 0x39, 0xe9}}
)

type automation struct{ table *[64]uintptr }

//go:uintptrescapes
func (u *automation) ok(slot int, args ...uintptr) bool {
	hr, _, _ := syscall.SyscallN(u.table[slot], append([]uintptr{uintptr(unsafe.Pointer(u))}, args...)...)
	return int32(hr) == 0
}

func (u *automation) release() {
	if u != nil {
		u.ok(2)
	}
}

func (u *automation) flag(slot int) bool {
	var v uint32
	return u.ok(slot, uintptr(unsafe.Pointer(&v))) && v != 0
}

func (u *automation) equals(slot int, value uint32) bool {
	var v uint32
	return u.ok(slot, uintptr(unsafe.Pointer(&v))) && v == value
}

var clearAutomationValue = sync.OnceValue(func() *syscall.LazyProc { return systemProcedure("oleaut32.dll", "VariantClear") })

// CurrentIsPassword alone defaults to false for an unsupported property.
// For text inputs insist on an explicit false from the provider.
func (u *automation) unmasked() bool {
	const passwordProperty = 30019
	return u.explicitBool(passwordProperty, false)
}

func (u *automation) explicitBool(id uintptr, expected bool) bool {
	const boolType = 11
	clear := clearAutomationValue()
	if clear == nil {
		return false
	}
	var v struct {
		kind     uint16
		reserved [3]uint16
		data     [2]uintptr
	}
	if !u.ok(11, id, 1, uintptr(unsafe.Pointer(&v))) {
		return false
	}
	defer clear.Call(uintptr(unsafe.Pointer(&v)))
	value := uint16(v.data[0])
	return v.kind == boolType && (expected && value == 0xffff || !expected && value == 0)
}

func (u *automation) editable() bool {
	const valuePattern = 10002
	var pattern *automation
	if !u.ok(14, valuePattern, uintptr(unsafe.Pointer(&valueID)), uintptr(unsafe.Pointer(&pattern))) || pattern == nil {
		return false
	}
	defer pattern.release()
	return pattern.equals(5, 0) // IUIAutomationValuePattern::CurrentIsReadOnly
}

// UI Automation exposes web search fields with suggestions as ComboBox,
// even for HTML textareas. A role alone never grants text input. Require an
// editable ValuePattern, explicit non-password state and a web document.
func (u *automation) textField(action webAction) bool {
	if action != webText && action != webEnter && action != webEnterConfirm {
		return false
	}
	var role uint32
	if !u.ok(elementRole, uintptr(unsafe.Pointer(&role))) || role != uiEdit && role != uiComboBox {
		return false
	}
	if !u.unmasked() || !u.editable() {
		return false
	}
	if role == uiComboBox {
		// In Chromium even a non-editable HTML select can expose a writable
		// ValuePattern. Require a text provider as well. Enter must also
		// pass the search scope check in inDocument.
		const textPatternAvailable = 30040
		return u.explicitBool(textPatternAvailable, true)
	}
	return true
}

func explicitMultiline(attributes string) bool {
	// Reject ambiguous or escaped delimiters rather than matching embedded
	// text in another attribute. Missing and duplicate flags are not true.
	if strings.ContainsAny(attributes, "\\\x00") {
		return false
	}
	found := false
	for token := range strings.SplitSeq(attributes, ";") {
		key, value, ok := strings.Cut(token, "=")
		if key != "multiline" {
			continue
		}
		if found || !ok || value != "true" {
			return false
		}
		found = true
	}
	return found
}

var automationStringLength = sync.OnceValue(func() *syscall.LazyProc { return systemProcedure("oleaut32.dll", "SysStringLen") })

func (u *automation) multiline() bool {
	return u.equals(elementRole, uiEdit) && explicitMultiline(u.attribute(30102))
}

// Only metadata properties used for the current routing decision. Never
// request Value, Name, the page URL, or the user's text or selection.
func (u *automation) attribute(id uintptr) string {
	switch id {
	case 30011, 30012, 30024, 30101, 30102:
	default:
		return ""
	}
	const bstrType = 8
	clear, length := clearAutomationValue(), automationStringLength()
	if clear == nil || length == nil {
		return ""
	}
	var v struct {
		kind     uint16
		reserved [3]uint16
		text     *uint16
		pad      uintptr
	}
	if !u.ok(11, id, 1, uintptr(unsafe.Pointer(&v))) {
		return ""
	}
	defer clear.Call(uintptr(unsafe.Pointer(&v)))
	if v.kind != bstrType || v.text == nil {
		return ""
	}
	n, _, _ := length.Call(uintptr(unsafe.Pointer(v.text)))
	if n == 0 || n > 1024 {
		return ""
	}
	data := unsafe.Slice(v.text, int(n))
	for _, unit := range data {
		if unit == 0 {
			return ""
		}
	}
	return syscall.UTF16ToString(data)
}

// All COM objects are created, used and released on the same MTA thread.
func (g *webGuard) serve(s surface) {
	defer close(g.stopped)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	client, cleanup := startAutomation()
	if cleanup != nil {
		defer cleanup()
	}
	// Chromium builds its accessibility tree lazily. Request just the
	// already selected root once during connection, before the first key.
	if client != nil && s.active() {
		var root *automation
		if client.ok(6, uintptr(s.owner.Window), uintptr(unsafe.Pointer(&root))) {
			root.release()
		}
	}
	// Pin the element on this COM thread only for the matching second
	// half of a page Return or an approved Chrome search click.
	var field *automation
	var expected webAction
	var expires time.Time
	var expiry <-chan time.Time
	reset := func() {
		field.release()
		field, expiry = nil, nil
	}
	defer reset()
	for {
		select {
		case <-g.done:
			return
		case <-expiry:
			reset()
		case q := <-g.requests:
			confirm := q.action == webEnterConfirm || q.action == webSearchActivate
			var verified *automation
			zone := webDenied
			if client != nil && (!confirm || field != nil && q.action == expected && time.Now().Before(expires)) {
				verified, zone = client.checked(q, field)
			}
			reset()
			now := time.Now()
			valid := verified != nil && now.Before(q.expires) && (!confirm || now.Before(expires))
			if valid && (q.action == webEnter && zone == webPage || q.action == webSearchClick && zone == webChromeSearch) {
				expected = webEnterConfirm
				if q.action == webSearchClick {
					expected = webSearchActivate
				}
				field = verified
				const ttl = 150 * time.Millisecond
				expires, expiry = now.Add(ttl), time.After(ttl)
			} else {
				verified.release()
			}
			if !valid {
				zone = webDenied
			}
			q.reply <- zone
		}
	}
}

func startAutomation() (*automation, func()) {
	initCOM := systemProcedure("ole32.dll", "CoInitializeEx")
	endCOM := systemProcedure("ole32.dll", "CoUninitialize")
	create := systemProcedure("ole32.dll", "CoCreateInstance")
	if initCOM == nil || endCOM == nil || create == nil {
		return nil, nil
	}
	hr, _, _ := initCOM.Call(0, 0)
	if int32(hr) < 0 {
		return nil, nil
	}
	var client *automation
	hr, _, _ = create.Call(uintptr(unsafe.Pointer(&uiaClass)), 0, 1, uintptr(unsafe.Pointer(&uia2ID)), uintptr(unsafe.Pointer(&client)))
	if int32(hr) != 0 || client == nil {
		endCOM.Call()
		return nil, nil
	}
	end := func() { client.release(); endCOM.Call() }
	// Default provider timeout is seconds, far longer than the turn watchdog.
	if !client.ok(61, 80) || !client.ok(63, 80) {
		end()
		return nil, nil
	}
	return client, end
}

func (u *automation) element(q webRequest) *automation {
	var element *automation
	if q.action == webPoint || q.action == webSearchClick {
		point, ok := clientScreen(uintptr(q.target.owner.Window), q.point, true)
		if !ok || !u.ok(7, point, uintptr(unsafe.Pointer(&element))) {
			return nil
		}
	} else if !u.ok(8, uintptr(unsafe.Pointer(&element))) {
		return nil
	}
	return element
}

func (u *automation) sameElement(a, b *automation) bool {
	var same int32
	return a != nil && b != nil && u.ok(3, uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(b)), uintptr(unsafe.Pointer(&same))) && same != 0
}

// The worker must release the verified reference on the same thread.
func (u *automation) checked(q webRequest, previous *automation) (*automation, webZone) {
	if time.Now().After(q.expires) || !q.target.active() {
		return nil, webDenied
	}
	element := u.element(q)
	if element == nil {
		return nil, webDenied
	}
	defer element.release()
	if (q.action == webEnterConfirm || q.action == webSearchActivate) && !u.sameElement(previous, element) {
		return nil, webDenied
	}
	if !element.equals(elementProcess, q.target.owner.Process) || !element.equals(elementOffscreen, 0) || !element.flag(elementEnabled) {
		return nil, webDenied
	}
	typing := q.action == webText || q.action == webEnter || q.action == webEnterConfirm
	if typing && !element.textField(q.action) {
		return nil, webDenied
	}
	var walker *automation
	if !u.ok(16, uintptr(unsafe.Pointer(&walker))) || walker == nil {
		return nil, webDenied
	}
	defer walker.release()
	zone := walker.route(q, element)
	if zone == webDenied || time.Now().After(q.expires) || !q.target.active() {
		return nil, webDenied
	}
	// Recheck the element after the walk. Never reuse a previous focus or
	// pointer result for another event, even at identical coordinates.
	current := u.element(q)
	if !u.sameElement(element, current) || !current.equals(elementPassword, 0) ||
		(typing && !current.textField(q.action)) ||
		(q.action != webPoint && q.action != webSearchClick && !current.flag(elementHasFocus)) {
		current.release()
		return nil, webDenied
	}
	return current, zone
}

// Do not walk the same Chrome toolbar twice for a keystroke. A matching
// class only selects the stricter check. It cannot grant search by itself.
func (w *automation) route(q webRequest, item *automation) webZone {
	if q.action == webSearchActivate {
		if q.allowChromeSearch && w.chromeSearchActivate(q, item) {
			return webChromeSearch
		}
		return webDenied
	}
	if q.action == webSearchClick {
		if q.allowChromeSearch && w.chromeSearchClick(q, item) {
			return webChromeSearch
		}
	} else if q.allowChromeSearch && item.attribute(30012) == "OmniboxViewViews" {
		if w.chromeSearchBox(q, item) {
			return webChromeSearch
		}
		return webDenied
	}
	if w.inDocument(q, item) {
		return webPage
	}
	return webDenied
}

func (w *automation) inDocument(q webRequest, item *automation) bool {
	document := false
	enter := q.action == webEnter || q.action == webEnterConfirm
	// A standalone combo might select a payment or another option. Only
	// allow submission for a search box or inside a search landmark.
	allowed := !enter || item.multiline() || item.attribute(30101) == "searchbox"
	for depth := 0; depth < 64; depth++ {
		if time.Now().After(q.expires) {
			return false
		}
		var role uint32
		var hwnd uintptr
		if !item.ok(elementRole, uintptr(unsafe.Pointer(&role))) || !item.ok(elementWindow, uintptr(unsafe.Pointer(&hwnd))) || !item.equals(elementPassword, 0) {
			return false
		}
		// Browser chrome, native dialogs, popups and address bars have no
		// web document ancestor underneath the selected top-level HWND.
		if role == uiEdit && !item.unmasked() {
			return false
		}
		if hwnd == uintptr(q.target.owner.Window) {
			return document && allowed
		}
		if hwnd != 0 && !q.target.ownsChild(hwnd) {
			return false
		}
		if !document && !allowed && depth > 0 && role == 50026 && item.attribute(30101) == "search" {
			allowed = true
		}
		if role == uiDocument {
			document = true
		}
		var parent *automation
		if !w.ok(3, uintptr(unsafe.Pointer(item)), uintptr(unsafe.Pointer(&parent))) || parent == nil {
			return false
		}
		defer parent.release()
		item = parent
	}
	return false
}
