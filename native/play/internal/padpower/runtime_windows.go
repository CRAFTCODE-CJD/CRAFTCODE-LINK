//go:build amd64

package padpower

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
)

// The only client of the demand-start service is the same protected
// Program Files image running without elevation for the enrolling user.
// SCM accepts a decimal client PID only. No shell, paths, device IDs,
// file content or session credentials from callers in the service.
const releasedCode = 101

func userSID(t windows.Token) string {
	u, err := t.GetTokenUser()
	if err != nil {
		return ""
	}
	return u.User.Sid.String()
}
func LocalSID() string { return userSID(windows.GetCurrentProcessToken()) }
func currentImage(path, expected string) bool {
	if path == "" || len(expected) != 64 {
		return false
	}
	exe, err := os.Executable()
	if err != nil || !strings.EqualFold(exe, path) {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, 32<<20))
	return err == nil && n > 0 && n < 32<<20 && hex.EncodeToString(h.Sum(nil)) == expected
}
func registered() (string, string, string, bool) {
	owner, id, digest, power, ok := Registration()
	return owner, id, power, ok && currentImage(InstalledPath(), digest)
}

func managed() (id, power string, ok bool) {
	owner, id, _, power, ok := Registration()
	return id, power, ok && owner != "" && owner == LocalSID()
}
func Sleeping() bool {
	id, power, ok := managed()
	if !ok || power != "sleeping" {
		return false
	}
	actual, state := Inspect()
	return id != "" && id == actual && state == "disabled"
}
func Absent() bool {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Services\\"+ServiceName, registry.QUERY_VALUE)
	if err == nil {
		k.Close()
	}
	return errors.Is(err, registry.ErrNotExist)
}
func Info() (string, string) {
	id, state := Inspect()
	if Absent() {
		switch state {
		case "enabled":
			if probeIdle(id) {
				return "compatible", "enabled"
			}
			return "compatible", "busy"
		case "missing":
			return "compatible", "unsupported"
		}
		return "compatible", "blocked"
	}
	want, power, ok := managed()
	if !ok || want != id {
		return "automatic", "blocked"
	}
	switch {
	case power == "sleeping" && state == "disabled":
		return "automatic", "sleeping"
	case state == "enabled" && (power == "busy" || Leased(power) || power == "active" && !probeIdle(id)):
		return "automatic", "busy"
	case state == "enabled" && power == "active":
		return "automatic", "enabled"
	}
	return "automatic", "blocked"
}

func leaseClient(args []string, sid string) windows.Handle {
	if len(args) != 2 || !strings.EqualFold(args[0], ServiceName) || len(args[1]) > 10 {
		return 0
	}
	p, err := strconv.ParseUint(args[1], 10, 32)
	if err != nil || p < 4 || strconv.FormatUint(p, 10) != args[1] {
		return 0
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, uint32(p))
	if err != nil {
		return 0
	}
	valid := false
	defer func() {
		if !valid {
			windows.CloseHandle(h)
		}
	}()
	var t windows.Token
	if windows.OpenProcessToken(h, windows.TOKEN_QUERY, &t) != nil {
		return 0
	}
	defer t.Close()
	if t.IsElevated() || userSID(t) != sid || sid == "" {
		return 0
	}
	var b [32768]uint16
	n := uint32(len(b))
	if windows.QueryFullProcessImageName(h, 0, &b[0], &n) != nil || n == 0 || n >= uint32(len(b)) || !strings.EqualFold(windows.UTF16ToString(b[:n]), InstalledPath()) {
		return 0
	}
	valid = true
	return h
}

type Handler struct{}

// A PID from the service's own protected record is used only for a wait.
// Treat access denied and even PID reuse by a running process as inconclusive.
func previousGone(pid uint32) bool {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return errors.Is(err, windows.ERROR_INVALID_PARAMETER)
	}
	defer windows.CloseHandle(h)
	return exited(h)
}

func exited(h windows.Handle) bool {
	state, err := windows.WaitForSingleObject(h, 0)
	return err == nil && state == windows.WAIT_OBJECT_0
}

func (Handler) Execute(args []string, controls <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending, WaitHint: 8500}
	owner, id, previous, ok := registered()
	if !ok {
		return true, 1
	}
	recoverOnly := len(args) == 3 && args[2] == "recover"
	if recoverOnly {
		args = args[:2]
	}
	h := leaseClient(args, owner)
	if h == 0 {
		return true, 2
	}
	defer windows.CloseHandle(h)
	alive := func() bool {
		v, e := windows.WaitForSingleObject(h, 0)
		return e == nil && v == uint32(windows.WAIT_TIMEOUT)
	}
	life := liveIO()
	mark := "lease-" + args[1]
	current := func() bool {
		sid, device, power, valid := registered()
		return valid && sid == owner && device == id && power == mark
	}
	if recoverOnly {
		// Recovery cannot wake a device or create a lease. An already
		// running service cannot be started a second time by SCM.
		mark = previous
		if !alive() || !life.recover(id, mark, previousGone, current, time.Sleep) {
			return true, 5
		}
		return false, 0
	}
	if !life.begin(id, previous, mark, alive) {
		return true, 3
	}
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	status <- running
	tick := time.NewTicker(80 * time.Millisecond)
	defer tick.Stop()
	finish := func() (bool, uint32) {
		status <- svc.Status{State: svc.StopPending, WaitHint: 8500}
		if !exited(h) {
			// A service stop is not proof of client exit. Leave the marker
			// for a fresh, authenticated check on the next launch.
			return true, 4
		}
		var code uint32
		if windows.GetExitCodeProcess(h, &code) == nil && code == releasedCode {
			if (previous == "active" || current()) && life.end(id, true) {
				return false, 0
			}
		} else if previous == "sleeping" &&
			life.recover(id, mark, func(uint32) bool { return exited(h) }, current, time.Sleep) {
			return false, 0
		}
		return true, 4
	}
	for {
		select {
		case req, ok := <-controls:
			if !ok || req.Cmd == svc.Stop || req.Cmd == svc.Shutdown {
				return finish()
			}
			if req.Cmd == svc.Interrogate {
				status <- running
			}
		case <-tick.C:
			if alive() {
				continue
			}
			return finish()
		}
	}
}

func leaseServiceState(h windows.Handle) uint32 {
	var status windows.SERVICE_STATUS_PROCESS
	var needed uint32
	if windows.QueryServiceStatusEx(h, windows.SC_STATUS_PROCESS_INFO, (*byte)(unsafe.Pointer(&status)), uint32(unsafe.Sizeof(status)), &needed) != nil {
		return 0
	}
	return status.CurrentState
}
func serviceHandle(access uint32) windows.Handle {
	mgr, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return 0
	}
	defer windows.CloseServiceHandle(mgr)
	name, _ := windows.UTF16PtrFromString(ServiceName)
	h, err := windows.OpenService(mgr, name, access)
	if err != nil {
		return 0
	}
	return h
}
func waitFor(h windows.Handle, desired uint32) bool {
	until := time.Now().Add(7 * time.Second)
	for time.Now().Before(until) {
		state := leaseServiceState(h)
		if state == desired {
			return true
		}
		if state == 0 || state == windows.SERVICE_STOPPED {
			return false
		}
		time.Sleep(40 * time.Millisecond)
	}
	return false
}
func Settled() bool {
	h := serviceHandle(windows.SERVICE_QUERY_STATUS)
	if h == 0 {
		return false
	}
	defer windows.CloseServiceHandle(h)
	return waitFor(h, windows.SERVICE_STOPPED)
}

// Executed only by the installed, non-elevated CLI for an unfinished
// automatic session. The caller cannot supply a path, device or target PID.
func RecoverLease() int {
	owner, _, power, ok := registered()
	if !ok || owner != LocalSID() || windows.GetCurrentProcessToken().IsElevated() || !Leased(power) {
		return 1
	}
	h := serviceHandle(windows.SERVICE_START | windows.SERVICE_QUERY_STATUS)
	if h == 0 {
		return 1
	}
	defer windows.CloseServiceHandle(h)
	if leaseServiceState(h) != windows.SERVICE_STOPPED || !previousGone(leasePID(power)) {
		return 1
	}
	pid, _ := windows.UTF16PtrFromString(strconv.Itoa(os.Getpid()))
	op, _ := windows.UTF16PtrFromString("recover")
	args := [2]*uint16{pid, op}
	if windows.StartService(h, 2, &args[0]) != nil || !waitFor(h, windows.SERVICE_STOPPED) || !Sleeping() {
		return 1
	}
	return 0
}
func HandleLease() int {
	owner, _, _, ok := registered()
	if !ok || owner != LocalSID() || windows.GetCurrentProcessToken().IsElevated() {
		return 1
	}
	h := serviceHandle(windows.SERVICE_START | windows.SERVICE_QUERY_STATUS)
	if h == 0 {
		return 1
	}
	defer windows.CloseServiceHandle(h)
	pid, _ := windows.UTF16PtrFromString(strconv.Itoa(os.Getpid()))
	if leaseServiceState(h) != windows.SERVICE_STOPPED || windows.StartService(h, 1, &pid) != nil || !waitFor(h, windows.SERVICE_RUNNING) {
		return 1
	}
	if _, err := fmt.Fprintln(os.Stdout, "ready"); err != nil {
		return 1
	}
	line, err := bufio.NewReaderSize(os.Stdin, 16).ReadSlice('\n')
	if err != nil || string(line) != "released\n" {
		return 1
	}
	return releasedCode
}
func Released(code int) bool { return code == releasedCode }
