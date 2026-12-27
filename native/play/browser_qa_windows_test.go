//go:build play_web_qa

// Opt-in Windows integration test. Only a fresh Chromium process on a
// separate non-interactive desktop with a local form or a blocked search is used.
package main

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"craftcode.link/loopback/target"
)

const fixture = `<!doctype html><meta charset=utf-8><title>LinkFormLoading</title>
<style>input,button,textarea{display:block;width:90vw;height:8vh}body{height:300vh}</style>
<form role=search><textarea id=searchBox role=combobox aria-autocomplete=both aria-controls=suggestions aria-owns=suggestions aria-expanded=false aria-haspopup=false autocomplete=off autofocus></textarea>
<ul role=listbox id=suggestions hidden></ul></form>
<input id=entry aria-multiline=true class=OmniboxViewViews>
<textarea id=notes></textarea>
<form id=searchForm><input id=plainSearch type=search></form>
<input role=combobox type=text aria-expanded=false>
<input type=password><input type=password role=combobox>
<input readonly><select><option>simple</option></select>
<script>
// Only the local page compares synthetic text. The QA client sees stage
// markers in its own title, never any field contents or UIA text values.
const fields = [searchBox, entry, notes, plainSearch];
const expected = ['Я х', 'Q ё', 'Я \nЁ', 'Б x'];
let step = 0, erase = false;
function start() {
  if (step === fields.length) { document.title = 'LinkFormDone'; return; }
  fields[step].focus();
  document.title = document.activeElement === fields[step] ? 'LinkFormReady' + step : 'LinkFormFail';
}
let submissions=0;
function search(e) {
  e.preventDefault();
  if ((step!==0 && step!==3) || fields[step].value!==expected[step] || ++submissions!== (step===0 ? 1:2)) {
    document.title='LinkFormFail';return;
  }
  document.title='LinkSubmitted'+step;
}
searchBox.addEventListener('keydown',e=>{ if(e.key==='Enter') search(e); });
searchForm.addEventListener('submit',search);
window.addEventListener('load', start);
document.addEventListener('input', ({target}) => {
  if (target !== fields[step]) { document.title = 'LinkFormFail'; return; }
  if (erase && target.value === expected[step].slice(0, -1)) {
    erase = false;
    step++;
    start();
  } else if (target.value === expected[step]) {
    erase = true;
    document.title = 'LinkFormErase' + step;
  }
});
</script>`

func TestLocalChromeDesktop(t *testing.T) { runLocalChromeDesktop(t, "TestWebStaticPage") }

func runLocalChromeDesktop(t *testing.T, test string) {
	dir := t.TempDir()
	// Chrome's metrics subprocess can keep a mapping open briefly after
	// the browser has exited. Retry cleanup only for the profile we created.
	t.Cleanup(func() {
		profile := filepath.Join(dir, "profile")
		for i := 0; i < 40; i++ {
			if os.RemoveAll(profile) == nil {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	})
	name := fmt.Sprintf("LinkLocalPage%d%d", os.Getpid(), time.Now().UnixNano())
	label, _ := syscall.UTF16PtrFromString(name)
	desktop, _, e := user32.NewProc("CreateDesktopW").Call(uintptr(unsafe.Pointer(label)), 0, 0, 0, 0xc3, 0)
	if desktop == 0 {
		t.Fatal(e)
	}
	defer user32.NewProc("CloseDesktop").Call(desktop)
	t.Setenv("LINK_QA_WEB_DIRECTORY", dir)
	t.Setenv("LINK_QA_WEB_DESKTOP", name)
	exe, _ := os.Executable()
	command, _ := syscall.UTF16PtrFromString(syscall.EscapeArg(exe) + " -test.run=^" + test + "$")
	var si syscall.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = label
	var pi syscall.ProcessInformation
	if err := syscall.CreateProcess(nil, command, nil, nil, false, 0x08000000, nil, nil, &si, &pi); err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(pi.Thread)
	defer syscall.CloseHandle(pi.Process)
	wait, err := syscall.WaitForSingleObject(pi.Process, 30000)
	if wait != 0 || err != nil {
		t.Fatal("fixture timeout")
	}
	report, _ := os.ReadFile(filepath.Join(dir, "status.txt"))
	var code uint32
	t.Log(string(report))
	if syscall.GetExitCodeProcess(pi.Process, &code) != nil || code != 0 || !strings.HasSuffix(string(report), "PASS\n") {
		t.Fatal("isolated browser test incomplete")
	}
}

func runIsolatedChrome(t *testing.T, form bool, verify func(isolatedForm, func(string, ...any))) {
	dir := os.Getenv("LINK_QA_WEB_DIRECTORY")
	name := os.Getenv("LINK_QA_WEB_DESKTOP")
	if dir == "" || !strings.HasPrefix(name, "LinkLocalPage") {
		t.SkipNow()
	}
	f, e := os.Create(filepath.Join(dir, "status.txt"))
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	log := func(msg string, args ...any) { fmt.Fprintf(f, msg+"\n", args...) }
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	tid, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetCurrentThreadId").Call()
	desk, _, _ := user32.NewProc("GetThreadDesktop").Call(tid)
	var label [256]uint16
	var length uint32
	if ok, _, _ := user32.NewProc("GetUserObjectInformationW").Call(desk, 2, uintptr(unsafe.Pointer(&label)), unsafe.Sizeof(label), uintptr(unsafe.Pointer(&length))); ok == 0 || syscall.UTF16ToString(label[:]) != name {
		log("wrong desktop")
		t.FailNow()
	}
	start := "chrome://newtab/"
	if form {
		path := filepath.Join(dir, "index.html")
		if os.WriteFile(path, []byte(fixture), 0600) != nil {
			t.FailNow()
		}
		page := url.URL{Scheme: "file", Path: "/" + filepath.ToSlash(path)}
		start = page.String()
	}
	// The disposable browser cannot resolve external hosts. Also route
	// requests to a loopback sink that closes sockets without reading them.
	proxy, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.FailNow()
	}
	defer proxy.Close()
	go func() {
		for {
			conn, err := proxy.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	chrome := filepath.Join(os.Getenv("ProgramFiles"), "Google", "Chrome", "Application", "chrome.exe")
	cmd := exec.Command(chrome, "--user-data-dir="+filepath.Join(dir, "profile"), "--disable-background-networking", "--disable-default-apps", "--disable-sync", "--no-first-run", "--no-default-browser-check", "--disable-component-update", "--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND", "--window-size=980,720", "--new-window", "--disable-quic", "--disable-extensions", "--proxy-server=http://"+proxy.Addr().String(), "--proxy-bypass-list=<-loopback>", start)
	if err := cmd.Start(); err != nil {
		log("could not launch test browser")
		t.FailNow()
	}
	var s surface
	defer func() {
		if s.handle != 0 {
			defer syscall.CloseHandle(s.handle)
		}
		if s.valid() {
			user32.NewProc("PostMessageW").Call(uintptr(s.owner.Window), 0x10, 0, 0)
		}
		done := make(chan struct{})
		go func() { cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(4 * time.Second):
			cmd.Process.Kill()
			<-done
		}
	}()
	inspectTestWindow := syscall.NewCallback(func(w, dummy uintptr) uintptr {
		var pid uint32
		windowThread.Call(w, uintptr(unsafe.Pointer(&pid)))
		if pid != uint32(cmd.Process.Pid) || !isBrowserSurface(nameOf(w)) {
			return 1
		}
		shown, _, _ := visible.Call(w)
		if shown == 0 {
			return 1
		}
		owner, h := target.Identify(uint32(w))
		if h == 0 {
			return 1
		}
		s = surface{owner, h, nameOf(w)}
		return 0
	})
	for i := 0; i < 60; i++ {
		time.Sleep(100 * time.Millisecond)
		user32.NewProc("EnumDesktopWindows").Call(desk, inspectTestWindow, 0)
		if s.handle != 0 {
			break
		}
	}
	if !s.valid() {
		log("no selected test browser on isolated desktop")
		t.FailNow()
	}
	if s.active() {
		log("wrong desktop")
		t.FailNow()
	}
	client, done := startAutomation()
	if client == nil {
		t.FailNow()
	}
	defer done()
	var walker *automation
	if !client.ok(16, uintptr(unsafe.Pointer(&walker))) || walker == nil {
		t.FailNow()
	}
	defer walker.release()
	verify(isolatedForm{s, client, walker}, log)
}

func TestWebStaticPage(t *testing.T) {
	runIsolatedChrome(t, true, func(probe isolatedForm, log func(string, ...any)) {
		s := probe.target
		status := func(value string) bool {
			for i := 0; i < 40; i++ {
				if !s.valid() {
					return false
				}
				var title [128]uint16
				user32.NewProc("GetWindowTextW").Call(uintptr(s.owner.Window), uintptr(unsafe.Pointer(&title[0])), 128)
				if strings.Contains(syscall.UTF16ToString(title[:]), value) {
					return true
				}
				time.Sleep(40 * time.Millisecond)
			}
			return false
		}
		if !status("LinkFormReady") {
			log("synthetic page not ready")
			t.FailNow()
		}
		tr := turn{target: s, mode: "both", text: true}
		defer tr.release()
		if s.active() {
			t.Fatal("isolated desktop unexpectedly active")
		}
		if state, ok := tr.single([]int{2048, 'A'}); !ok || state != "text-unavailable" || tr.browser != nil {
			log("unfocused text accepted")
			t.FailNow()
		}
		log("PASS inactive desktop blocks input")

		if !probe.checkPage() {
			log("fixture role or document scope mismatch")
			t.FailNow()
		}
		log("PASS search combo, input and textarea allowed. Browser UI, passwords, read-only and select denied")
		for stage, sample := range []string{"Я х", "Q ё", "Я \rЁ", "Б x"} {
			if !status(fmt.Sprintf("LinkFormReady%d", stage)) {
				log("field %d unavailable", stage)
				t.FailNow()
			}
			if !probe.typeSample(&tr, stage, sample) || !status(fmt.Sprintf("LinkFormErase%d", stage)) {
				log("field %d typing failed", stage)
				t.FailNow()
			}
			if stage == 0 || stage == 3 {
				if !probe.typeSample(&tr, stage, "\r") || !status(fmt.Sprintf("LinkSubmitted%d", stage)) {
					log("search %d did not submit once", stage)
					t.FailNow()
				}
			}
			if !probe.typeSample(&tr, stage, "\b") {
				log("field %d erase failed", stage)
				t.FailNow()
			}
		}
		if !status("LinkFormDone") {
			log("fixture did not verify final deletion")
			t.FailNow()
		}
		log("PASS both Enter search submissions, text input, textarea, Cyrillic, spaces, Backspace and line break")
		log("PASS")
	})
}

type isolatedForm struct {
	target         surface
	client, walker *automation
}

// On an inactive desktop GetFocusedElement cannot yield a valid foreground
// target. Inspect only the isolated process's own accessibility subtree.
func (p isolatedForm) walk(until time.Time, visit func(*automation) bool) bool {
	var root *automation
	if !p.target.valid() || !p.client.ok(6, uintptr(p.target.owner.Window), uintptr(unsafe.Pointer(&root))) || root == nil {
		return false
	}
	defer root.release()
	count := 0
	var scan func(*automation, int) bool
	scan = func(node *automation, depth int) bool {
		if depth > 48 || count > 384 || time.Now().After(until) {
			return false
		}
		count++
		if visit(node) {
			return true
		}
		var child *automation
		if !p.walker.ok(4, uintptr(unsafe.Pointer(node)), uintptr(unsafe.Pointer(&child))) {
			return false
		}
		for child != nil {
			if scan(child, depth+1) {
				child.release()
				return true
			}
			var next *automation
			ok := p.walker.ok(6, uintptr(unsafe.Pointer(child)), uintptr(unsafe.Pointer(&next)))
			child.release()
			if !ok || count > 384 || time.Now().After(until) {
				next.release()
				return false
			}
			child = next
		}
		return false
	}
	return scan(root, 0)
}

func (p isolatedForm) checkPage() bool {
	until := time.Now().Add(5 * time.Second)
	for time.Now().Before(until) {
		var search, plain, multi, protected, locked, outside, choice, otherCombo int
		unexpected := false
		p.walk(until, func(node *automation) bool {
			if !node.equals(elementProcess, p.target.owner.Process) {
				return false
			}
			combo := node.equals(elementRole, uiComboBox)
			if !combo && !node.equals(elementRole, uiEdit) {
				return false
			}
			doc := p.walker.inDocument(webRequest{target: p.target, action: webText, expires: until}, node)
			text := node.textField(webText)
			enter := node.textField(webEnter) && p.walker.inDocument(webRequest{target: p.target, action: webEnter, expires: until}, node)
			switch {
			case node.flag(elementPassword):
				unexpected = doc || text || enter
				protected++
			case !doc:
				if text {
					outside++
				}
			case !node.editable():
				unexpected = text || enter
				if combo {
					choice++
				} else {
					locked++
				}
			case combo && !text:
				unexpected = enter
				choice++
			case combo && !enter:
				otherCombo++
			case combo || node.attribute(30101) == "searchbox":
				unexpected = !enter
				search++
			case text && enter:
				multi++
			case text:
				plain++
			}
			return unexpected
		})
		if unexpected {
			return false
		}
		if search == 2 && otherCombo == 1 && multi == 1 && plain == 1 && protected == 2 && outside >= 1 && locked == 1 && choice == 1 {
			return true
		}
		time.Sleep(120 * time.Millisecond)
	}
	return false
}

// The dispatch below exists only in this opt-in test. It is confined to the
// static form on its verified private desktop and cannot activate any window.
// The real turn remains blocked on that desktop, as asserted above.
func (p isolatedForm) typeSample(tr *turn, stage int, sample string) bool {
	until := time.Now().Add(3 * time.Second)
	for time.Now().Before(until) {
		attempted := false
		success := p.walk(until, func(node *automation) bool {
			allowed := func(action webAction) bool {
				return p.target.valid() && !p.target.active() && node.equals(elementProcess, p.target.owner.Process) &&
					node.equals(elementOffscreen, 0) && node.flag(elementEnabled) &&
					node.textField(action) && p.walker.route(webRequest{target: p.target, action: action, expires: until}, node) == webPage &&
					node.flag(elementHasFocus)
			}
			if attempted || !node.flag(elementHasFocus) || !allowed(webText) {
				return false
			}
			if node.equals(elementRole, uiComboBox) != (stage == 0) || allowed(webEnter) != (stage != 1) {
				return false
			}
			// A site can copy the native class. The focused text box is still
			// an HTML input and must never inherit the host's omnibox grant.
			if stage == 1 {
				if node.attribute(30012) != "OmniboxViewViews" {
					return false
				}
				for _, action := range []webAction{webText, webEnter} {
					q := webRequest{target: p.target, action: action, expires: until, allowChromeSearch: true}
					if p.walker.route(q, node) != webDenied {
						return false
					}
				}
			}
			attempted = true
			to := p.target.root()
			send := func(r recipient, code, a, b uintptr, release bool) delivery {
				if r != to || !p.target.valid() || p.target.active() || (!release && !node.flag(elementHasFocus)) {
					return refused
				}
				var result uintptr
				if ok, _, _ := message.Call(to.window, code, a, b, 0x23, 100, uintptr(unsafe.Pointer(&result))); ok != 0 {
					return delivered
				}
				return refused
			}
			for _, ch := range sample {
				tr.begin(150 * time.Millisecond)
				switch ch {
				case '\b':
					if !allowed(webText) || !tr.tapOnce(to, send, &tr.backspace, 0x08, 0x000e0001) {
						return false
					}
				case '\r':
					if !allowed(webEnter) {
						return false
					}
					if state, ok := tr.browserLineBreak(to, send, func() bool { return allowed(webEnterConfirm) }); !ok || state == "text-unavailable" {
						return false
					}
				default:
					if !allowed(webText) || send(to, 0x102, uintptr(ch), 1, false) != delivered {
						return false
					}
				}
			}
			return true
		})
		if attempted {
			return success
		}
		time.Sleep(120 * time.Millisecond)
	}
	return false
}
