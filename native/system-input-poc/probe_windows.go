//go:build windows

package main

// RP-01A read-only probe. It inspects what Windows 10/11 currently exposes
// through the standard XInput and Raw Input APIs, plus whether the candidate
// signed system backends are installed. It never installs a driver, never
// injects input, never patches a game and never creates a game SDK.

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

type xinputGamepad struct {
	Buttons      uint16
	TriggerLeft  uint8
	TriggerRight uint8
	ThumbLX      int16
	ThumbLY      int16
	ThumbRX      int16
	ThumbRY      int16
}

type xinputCapabilities struct {
	Type      uint8
	SubType   uint8
	Flags     uint16
	Gamepad   xinputGamepad
	Vibration struct {
		LeftMotorSpeed  uint16
		RightMotorSpeed uint16
	}
}

type xinputState struct {
	PacketNumber uint32
	Gamepad      xinputGamepad
}

type xinputDevice struct {
	Slot            int    `json:"slot"`
	Connected       bool   `json:"connected"`
	SubType         uint8  `json:"subtype"`
	Buttons         uint16 `json:"buttonsMask"`
	TriggersPresent bool   `json:"triggersPresent"`
	SticksPresent   bool   `json:"sticksPresent"`
}

type hidDevice struct {
	Kind  string `json:"kind"`
	VID   string `json:"vid,omitempty"`
	PID   string `json:"pid,omitempty"`
	Usage string `json:"usage"`
	Count int    `json:"count,omitempty"`
}

type driverState struct {
	Name     string `json:"name"`
	Present  bool   `json:"present"`
	Running  bool   `json:"running"`
	State    string `json:"state"`
	Role     string `json:"role"`
	FilePath string `json:"-"`
}

type probeResult struct {
	Platform   string        `json:"platform"`
	Build      string        `json:"build"`
	Arch       string        `json:"arch"`
	XInput     []xinputDevice `json:"xinput"`
	RawHID     []hidDevice    `json:"rawHid"`
	Drivers    []driverState  `json:"drivers"`
	Backend    string         `json:"backendStatus"`
	BackendWhy string         `json:"backendWhy"`
	Notes      []string       `json:"notes"`
}

var vidpid = regexp.MustCompile(`(?i)VID_([0-9A-F]{4})&PID_([0-9A-F]{4})`)

func systemDir() string {
	var buf [260]uint16
	n, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || n >= uintptr(len(buf)) {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func probeXInput() []xinputDevice {
	devices := make([]xinputDevice, 0, 4)
	dll := syscall.NewLazyDLL(filepath.Join(systemDir(), "xinput1_4.dll"))
	getCaps := dll.NewProc("XInputGetCapabilities")
	getState := dll.NewProc("XInputGetState")
	if getCaps.Find() != nil {
		return devices
	}
	for slot := 0; slot < 4; slot++ {
		dev := xinputDevice{Slot: slot + 1}
		var caps xinputCapabilities
		status, _, _ := getCaps.Call(uintptr(slot), 0, uintptr(unsafe.Pointer(&caps)))
		if status == 0 {
			dev.Connected = true
			dev.SubType = caps.SubType
			dev.Buttons = caps.Gamepad.Buttons
			dev.TriggersPresent = caps.Gamepad.TriggerLeft != 0 || caps.Gamepad.TriggerRight != 0
			dev.SticksPresent = caps.Gamepad.ThumbLX != 0 || caps.Gamepad.ThumbLY != 0 || caps.Gamepad.ThumbRX != 0 || caps.Gamepad.ThumbRY != 0
			if getState.Find() == nil {
				var state xinputState
				if status, _, _ := getState.Call(uintptr(slot), uintptr(unsafe.Pointer(&state))); status == 0 {
					dev.Buttons = state.Gamepad.Buttons
				}
			}
		}
		devices = append(devices, dev)
	}
	return devices
}

func probeRawInput() []hidDevice {
	user32 := syscall.NewLazyDLL("user32.dll")
	getList := user32.NewProc("GetRawInputDeviceList")
	getInfo := user32.NewProc("GetRawInputDeviceInfoW")
	if getList.Find() != nil || getInfo.Find() != nil {
		return nil
	}
	var count uint32
	const rimitDeviceList = 0
	if status, _, _ := getList.Call(0, uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Sizeof(uintptr(0))*2)); status == ^uintptr(0) || count == 0 || count > 512 {
		return nil
	}
	type rawListEntry struct {
		hDevice uintptr
		dwType  uint32
	}
	entries := make([]rawListEntry, count)
	size := uint32(len(entries))
	if status, _, _ := getList.Call(uintptr(unsafe.Pointer(&entries[0])), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Sizeof(uintptr(0))*2)); status == ^uintptr(0) {
		return nil
	}
	result := make([]hidDevice, 0, 4)
	keyboards, mice, gamepads := 0, 0, 0
	var seen = map[string]bool{}
	const (
		rimTypeMouse    = 0
		rimTypeKeyboard = 1
		rimTypeHID      = 2
		ridiDeviceInfo  = 0x2000000b
		ridiDeviceName  = 0x20000002
	)
	_ = rimitDeviceList
	for i := uint32(0); i < size && i < count; i++ {
		switch entries[i].dwType {
		case rimTypeMouse:
			mice++
		case rimTypeKeyboard:
			keyboards++
		case rimTypeHID:
			// RID_DEVICE_INFO is 32 bytes on x64; read dwType and the HID union.
			buf := make([]byte, 48)
			infoSize := uint32(len(buf))
			if status, _, _ := getInfo.Call(entries[i].hDevice, ridiDeviceInfo, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&infoSize))); status == ^uintptr(0) {
				continue
			}
			usagePage := binary.LittleEndian.Uint16(buf[20:22])
			usage := binary.LittleEndian.Uint16(buf[22:24])
			if usagePage != 0x01 || (usage != 0x04 && usage != 0x05) {
				continue
			}
			gamepads++
			nameBuf := make([]uint16, 512)
			nameSize := uint32(len(nameBuf))
			vid, pid := "", ""
			if status, _, _ := getInfo.Call(entries[i].hDevice, ridiDeviceName, uintptr(unsafe.Pointer(&nameBuf[0])), uintptr(unsafe.Pointer(&nameSize))); status != ^uintptr(0) {
				raw := string(utf16.Decode(nameBuf))
				if m := vidpid.FindStringSubmatch(raw); m != nil {
					vid, pid = strings.ToUpper(m[1]), strings.ToUpper(m[2])
				}
			}
			key := vid + ":" + pid
			if !seen[key] {
				seen[key] = true
				result = append(result, hidDevice{Kind: "gamepad", VID: vid, PID: pid, Usage: "0x01/0x05"})
			}
		}
	}
	result = append(result, hidDevice{Kind: "keyboard", Usage: "0x01/0x06", Count: keyboards}, hidDevice{Kind: "mouse", Usage: "0x01/0x02", Count: mice})
	return result
}

func hiddenCommand(name string, args ...string) (string, int) {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return string(out), exit.ExitCode()
		}
		return string(out), -1
	}
	return string(out), 0
}

func probeDriver(name, role, path string) driverState {
	st := driverState{Name: name, Role: role, FilePath: path, State: "not-installed"}
	if path != "" {
		if _, err := os.Stat(path); err == nil {
			st.Present = true
		}
	}
	out, code := hiddenCommand("sc.exe", "query", name)
	if code == 0 {
		st.Present = true
		upper := strings.ToUpper(out)
		if strings.Contains(upper, "RUNNING") {
			st.Running = true
			st.State = "running"
		} else if strings.Contains(upper, "STOPPED") {
			st.State = "stopped"
		} else {
			st.State = "present"
		}
	}
	return st
}

func probeSystem() probeResult {
	osInfo := syscall.NewLazyDLL("ntdll.dll").NewProc("RtlGetVersion")
	_ = osInfo
	sys := systemDir()
	result := probeResult{
		Platform: "windows",
		Arch:     os.Getenv("PROCESSOR_ARCHITECTURE"),
		XInput:   probeXInput(),
		RawHID:   probeRawInput(),
		Notes: []string{
			"Read-only proof of concept: no driver was installed, no input was injected and no game was modified.",
			"Probe uses only standard Windows XInput/Raw Input and service/file presence checks.",
		},
	}
	out, _ := hiddenCommand("cmd.exe", "/c", "ver")
	result.Build = strings.TrimSpace(out)
	heading := "Windows 10/11 build: " + result.Build
	_ = heading
	driverDir := filepath.Join(filepath.Dir(sys), "drivers")
	result.Drivers = []driverState{
		probeDriver("ViGEmBus", "virtual Xbox 360 / DualShock 4 gamepad (BSD-3-Clause, archived 1.22.0)", filepath.Join(driverDir, "ViGEmBus.sys")),
		probeDriver("FakerInput", "virtual HID keyboard / mouse (MIT, UMDF)", filepath.Join(driverDir, "UMDF", "FakerInput.dll")),
	}
	available := false
	why := []string{}
	for _, d := range result.Drivers {
		if d.Name == "ViGEmBus" {
			if d.Present {
				available = true
			} else {
				why = append(why, "ViGEmBus driver is not installed")
			}
		}
		if d.Name == "FakerInput" && !d.Present {
			why = append(why, "FakerInput driver is not installed")
		}
	}
	if available {
		result.Backend = "installed_not_tested"
		result.BackendWhy = "driver present; real create/neutralize/destroy still requires a separate consented POC run"
	} else {
		result.Backend = "BLOCKED_DRIVER_NOT_INSTALLED"
		result.BackendWhy = strings.Join(why, "; ")
	}
	return result
}

func printProbe() {
	data, err := json.MarshalIndent(probeSystem(), "", "  ")
	if err != nil {
		os.Exit(2)
	}
	os.Stdout.Write(data)
	os.Stdout.Write([]byte("\n"))
}
