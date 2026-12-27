//go:build amd64

package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"unsafe"

	"craftcode.link/play/internal/padpower"
	"golang.org/x/sys/windows"
)

var careHash, careBytes string // linked only in isolated x64 Playtest

func managedSleep() bool { return viiperChannel == "playtest" && careHash != "" && padpower.Sleeping() }

func carePin(path string) *os.File {
	size, err := strconv.ParseInt(careBytes, 10, 64)
	if err != nil || size < 1 || size > 32<<20 || len(careHash) != 64 {
		return nil
	}
	return pinComponent(path, careHash, size)
}

// Use the system UAC dialog for one explicit install/removal. The component
// also requests confirmation on the elevated side. Never launch supplied
// paths, scripts, setup switches or arbitrary apps with elevated privileges.
type shellInfo struct {
	Size, Mask                        uint32
	Window                            uintptr
	Verb, File, Parameters, Directory *uint16
	Show                              int32
	Instance, IDList, Class, ClassKey uintptr
	Hotkey                            uint32
	Icon                              uintptr
	Process                           windows.Handle
}

func changeMode(setup bool, lang string) string {
	exe, err := os.Executable()
	if err != nil {
		return "error"
	}
	path := filepath.Join(filepath.Dir(exe), "link-pad-care.exe")
	file := carePin(path)
	if file == nil {
		return "untrusted"
	}
	defer file.Close()
	sys, err := windows.GetSystemDirectory()
	if err != nil {
		return "error"
	}
	sid := padpower.LocalSID()
	if sid == "" {
		return "error"
	}
	op := "--remove"
	if setup {
		op = "--enroll"
		if !padpower.Absent() || usbipStatus() != "ready" {
			return "untrusted"
		}
		if start, status := installedViiper(sys); status != "" || start == nil {
			return "untrusted"
		}
		id, state := padpower.Inspect()
		if state != "enabled" || !padpower.Idle(id) {
			return "busy"
		}
	} else if padpower.Absent() {
		return "cancelled"
	}
	if gameStatus() != "ok" {
		return "blocked"
	}
	verb, _ := windows.UTF16PtrFromString("runas")
	target, _ := windows.UTF16PtrFromString(path)
	args, _ := windows.UTF16PtrFromString(windows.ComposeCommandLine([]string{op, lang, sid}))
	cwd, _ := windows.UTF16PtrFromString(sys)
	info := shellInfo{Mask: 0x40 | 0x100, Verb: verb, File: target, Parameters: args, Directory: cwd, Show: windows.SW_SHOWNORMAL}
	info.Size = uint32(unsafe.Sizeof(info))
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE) != nil {
		return "error"
	}
	defer windows.CoUninitialize()
	ok, _, code := windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 || info.Process == 0 {
		if code == windows.ERROR_CANCELLED {
			return "cancelled"
		}
		return "error"
	}
	defer windows.CloseHandle(info.Process)
	ended, err := windows.WaitForSingleObject(info.Process, windows.INFINITE)
	var exit uint32
	if err != nil || ended != windows.WAIT_OBJECT_0 || windows.GetExitCodeProcess(info.Process, &exit) != nil {
		return "error"
	}
	if exit == 2 {
		return "cancelled"
	}
	if exit != 0 {
		return "error"
	}
	if !setup {
		if padpower.Absent() {
			return "ok"
		}
		return "error"
	}
	// Complete explicit setup by putting the dedicated idle controller to
	// sleep once. The normal probe never starts the service.
	_ = holdPower(strings.NewReader("released\n"), io.Discard)
	return "ok"
}

func holdPower(input io.Reader, output io.Writer) string {
	if padpower.Absent() {
		return "compatible"
	}
	owner, _, digest, power, ok := padpower.Registration()
	if !ok || owner != padpower.LocalSID() || digest != careHash {
		return "blocked"
	}
	if power == "busy" {
		// A previous attempt found shared use or a device error. Continue
		// in compatible mode without issuing any power command.
		if usbipStatus() == "ready" && padpower.Settled() {
			return "compatible"
		}
		return "blocked"
	}
	if power != "active" && power != "sleeping" {
		return "blocked"
	}
	path := padpower.InstalledPath()
	file := carePin(path)
	if file == nil {
		return "blocked"
	}
	defer file.Close()
	cmd := exec.Command(path, "--hold")
	cmd.Dir = filepath.Dir(path)
	cmd.Stdin = input
	cmd.Stdout = output
	if err := cmd.Run(); err == nil || cmd.ProcessState == nil || !padpower.Released(cmd.ProcessState.ExitCode()) {
		return "blocked"
	}
	if !padpower.Settled() {
		return "blocked"
	}
	return "done"
}

func recoverPower() string {
	owner, _, digest, power, ok := padpower.Registration()
	if !ok || owner != padpower.LocalSID() || digest != careHash || !padpower.Leased(power) {
		return "skipped"
	}
	path := padpower.InstalledPath()
	file := carePin(path)
	if file == nil {
		return "blocked"
	}
	defer file.Close()
	cmd := exec.Command(path, "--recover")
	cmd.Dir = filepath.Dir(path)
	if cmd.Run() != nil {
		return "blocked"
	}
	return "done"
}

func powerCommand(op string) string {
	if viiperChannel != "playtest" || careHash == "" || windows.GetCurrentProcessToken().IsElevated() {
		return "unsupported"
	}
	switch op {
	case "--power-recover":
		return recoverPower()
	case "--power-state":
		mode, power := padpower.Info()
		if mode == "automatic" {
			if _, _, digest, _, ok := padpower.Registration(); !ok || digest != careHash {
				power = "blocked"
			}
		}
		return fmt.Sprintf("%s %s", mode, power)
	case "--power-hold":
		if gameStatus() != "ok" {
			return "blocked"
		}
		return holdPower(os.Stdin, os.Stdout)
	case "--automatic-ru", "--automatic-en", "--compatible-ru", "--compatible-en":
		return changeMode(strings.HasPrefix(op, "--automatic-"), op[len(op)-2:])
	}
	return "invalid"
}
