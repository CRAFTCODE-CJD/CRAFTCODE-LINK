//go:build amd64

package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Official portable v0.10.3. Never launch the installer, an existing
// VIIPER service, or a program selected by a caller or a guest.
const viiperHash = "f5ef497871cfd6ceee7819964a6759a73eb7c7de2b4ce6ac471974d5b2b96f81"
const viiperBytes = 14642504

var viiperChannel string // Set by the isolated playtest build only.

func pinComponent(path, expected string, size int64) *os.File {
	if !filepath.IsAbs(path) || strings.HasPrefix(path, "\\\\") {
		return nil
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil
	}
	f := os.NewFile(uintptr(h), path)
	var actual [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &actual[0], uint32(len(actual)), 0)
	var stat windows.ByHandleFileInformation
	if err != nil || n >= uint32(len(actual)) || !strings.EqualFold(windows.UTF16ToString(actual[:n]), "\\\\?\\"+path) ||
		windows.GetFileInformationByHandle(h, &stat) != nil || stat.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		stat.FileSizeHigh != 0 || stat.FileSizeLow == 0 || stat.FileSizeLow > 32<<20 || (size != 0 && (int64(stat.FileSizeLow) != size || stat.NumberOfLinks != 1)) {
		f.Close()
		return nil
	}
	hash := sha256.New()
	read, err := io.Copy(hash, f)
	if err != nil || read != int64(stat.FileSizeLow) || hex.EncodeToString(hash.Sum(nil)) != expected {
		f.Close()
		return nil
	}
	return f
}

func installedViiper(system string) (func(func() bool) (*viiperSession, bool), string) {
	if viiperChannel != "playtest" {
		return nil, ""
	}
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil || !filepath.IsAbs(base) {
		return nil, xboxUnavailable
	}
	path := filepath.Join(base, "CRAFTCODE LINK Playtest", "Play", "VIIPER", "viiper.exe")
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil, ""
	}
	exe := pinComponent(path, viiperHash, viiperBytes)
	if exe == nil {
		return nil, xboxUntrusted
	}
	exe.Close()
	// A settings or seat probe may report a verified sleeping device as
	// available. Actual attachment below still requires an enabled driver.
	if !managedSleep() {
		switch usbipStatus() {
		case "ready":
		case "missing":
			return nil, xboxMissing
		default:
			return nil, xboxUntrusted
		}
	}
	return func(active func() bool) (*viiperSession, bool) {
		if !active() {
			return nil, false
		}
		exe := pinComponent(path, viiperHash, viiperBytes)
		if exe == nil {
			return nil, false
		}
		defer exe.Close()
		if usbipStatus() != "ready" || !active() {
			return nil, false
		}
		return startViiper(system, path, active, true)
	}, ""
}

// Fresh ports for both listeners. VIIPER binds USB first and aborts on a
// collision. The API must subsequently authenticate using this launch's key.
func viiperAddresses() (string, string, bool) {
	usb, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", "", false
	}
	defer usb.Close()
	api, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", "", false
	}
	defer api.Close()
	return usb.Addr().String(), api.Addr().String(), true
}

func viiperEnvironment(system, dir, usb, api string, attach bool) []uint16 {
	// No inherited config, proxy, debug logger or executable search path.
	// No child command is allowed as a fallback for failed USB/IP attachment.
	entries := []string{"APPDATA=" + dir, "LOCALAPPDATA=" + dir, "PATH=", "SystemRoot=" + filepath.Dir(system), "TEMP=" + dir, "TMP=" + dir,
		"VIIPER_API_ADDR=" + api, "VIIPER_API_AUTO_ATTACH_LOCAL_CLIENT=" + map[bool]string{true: "true", false: "false"}[attach],
		"VIIPER_API_AUTO_ATTACH_WINDOWS_NATIVE=true", "VIIPER_API_REQUIRE_LOCALHOST_AUTH=true", "VIIPER_LOG_LEVEL=error",
		"VIIPER_NO_TRAY=true", "VIIPER_UPDATE_NOTIFY=none", "VIIPER_USB_ADDR=" + usb, "VIIPER_USB_REPORT_BUFFER=0", "WINDIR=" + filepath.Dir(system)}
	return utf16.Encode([]rune(strings.Join(entries, "\x00") + "\x00\x00"))
}

// A separate Job owned by this grant. No inherited handles. Associate
// before running the first instruction, including on slow machines.
func viiperJob(path, dir string, env []uint16) (func() bool, bool) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, false
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS
	info.BasicLimitInformation.ActiveProcessLimit = 1
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		windows.CloseHandle(job)
		return nil, false
	}
	exe, e1 := windows.UTF16PtrFromString(path)
	args, e2 := windows.UTF16PtrFromString(windows.ComposeCommandLine([]string{path, "server"}))
	wd, e3 := windows.UTF16PtrFromString(dir)
	var startup windows.StartupInfo
	startup.Cb = uint32(unsafe.Sizeof(startup))
	var proc windows.ProcessInformation
	if e1 != nil || e2 != nil || e3 != nil || windows.CreateProcess(exe, args, nil, nil, false, windows.CREATE_NO_WINDOW|windows.CREATE_SUSPENDED|windows.CREATE_UNICODE_ENVIRONMENT, &env[0], wd, &startup, &proc) != nil {
		windows.CloseHandle(job)
		return nil, false
	}
	defer windows.CloseHandle(proc.Thread)
	if windows.AssignProcessToJobObject(job, proc.Process) != nil {
		windows.TerminateProcess(proc.Process, 1)
		windows.CloseHandle(proc.Process)
		windows.CloseHandle(job)
		return nil, false
	}
	stop := sync.OnceValue(func() bool {
		closed := windows.CloseHandle(job) == nil
		state, err := windows.WaitForSingleObject(proc.Process, 300)
		windows.CloseHandle(proc.Process)
		return closed && err == nil && state == windows.WAIT_OBJECT_0
	})
	if _, err = windows.ResumeThread(proc.Thread); err != nil {
		stop()
		return nil, false
	}
	return stop, true
}

func startViiper(system, path string, active func() bool, attach bool) (*viiperSession, bool) {
	usb, api, ok := viiperAddresses()
	if !ok {
		return nil, false
	}
	// Keep the key out of arguments, inherited environment and logs. A fresh
	// empty working directory also excludes pre-existing VIIPER config files.
	dir, err := os.MkdirTemp(filepath.Dir(path), ".session-")
	if err != nil {
		return nil, false
	}
	config := filepath.Join(dir, "VIIPER")
	key := filepath.Join(config, "viiper.key.txt")
	cleanup := func() bool {
		for _, p := range []string{key, config, dir} {
			if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
				return false
			}
		}
		return true
	}
	var nonce [32]byte
	rand.Read(nonce[:])
	secret := hex.EncodeToString(nonce[:])
	if os.Mkdir(config, 0700) != nil || os.WriteFile(key, []byte(secret), 0600) != nil || !active() {
		cleanup()
		return nil, false
	}
	stop, ok := viiperJob(path, dir, viiperEnvironment(system, dir, usb, api, attach))
	if !ok {
		cleanup()
		return nil, false
	}
	closeAll := sync.OnceValue(func() bool { stopped := stop(); return cleanup() && stopped })
	deadline := time.Now().Add(2200 * time.Millisecond)
	for active() && time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp4", api, 25*time.Millisecond)
		if err == nil {
			conn.Close()
			// Server reads the credential before it starts accepting.
			if os.Remove(key) != nil || !active() {
				break
			}
			return &viiperSession{usb: usb, address: api, secret: secret, close: closeAll}, true
		}
		time.Sleep(8 * time.Millisecond)
	}
	closeAll()
	return nil, false
}
