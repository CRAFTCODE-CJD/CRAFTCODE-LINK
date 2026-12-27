//go:build amd64

// Package padpower operates on one pinned usbip-win2 virtual host controller.
// The owner must enforce local consent, exclusive use of USB/IP on this PC and
// ownership of the exact instance across power changes. No remote identifiers.
package padpower

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// Checked against the signed usbip-win2 0.9.8.1 x64 package. As in
// native/play/usbip_windows.go, neither service name nor path comes from IPC.
const (
	udeDigest       = "abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a"
	filterDigest    = "b93a5fc3c23d56f9b49634742374e32f269e53f764caa2d5fcb43e3259f7eced"
	udeHardware     = "ROOT\\USBIP_WIN2\\UDE"
	instancePrefix  = "ROOT\\USB\\"
	disabledProblem = 22    // CM_PROB_DISABLED
	disablePersist  = 8 | 4 // CM_DISABLE_PERSIST | CM_DISABLE_UI_NOT_OK, polite
)

var (
	usbClass    = windows.GUID{Data1: 0x36fc9e60, Data2: 0xc465, Data3: 0x11cf, Data4: [8]byte{0x80, 0x56, 0x44, 0x45, 0x53, 0x54, 0x00, 0x00}}
	vhciClass   = windows.GUID{Data1: 0xb4030c06, Data2: 0xdc5f, Data3: 0x4fcc, Data4: [8]byte{0x87, 0xeb, 0xe5, 0x51, 0x5a, 0x09, 0x35, 0xc0}}
	cfgManager  = windows.NewLazySystemDLL("cfgmgr32.dll")
	getChild    = cfgManager.NewProc("CM_Get_Child")
	getSibling  = cfgManager.NewProc("CM_Get_Sibling")
	getID       = cfgManager.NewProc("CM_Get_Device_IDW")
	enableNode  = cfgManager.NewProc("CM_Enable_DevNode")
	disableNode = cfgManager.NewProc("CM_Disable_DevNode")
	powerLock   sync.Mutex
)

type controller struct {
	id, state, link string
	node            windows.DEVINST
	flags           uint32
}

func imagePath(system, service, raw string) string {
	if service != "usbip2_ude" && service != "usbip2_filter" {
		return ""
	}
	root := filepath.Dir(system) + "\\"
	parent := "System32\\DriverStore\\FileRepository\\" + service + ".inf_amd64_"
	name := "\\" + service + ".sys"
	for _, base := range []string{"\\SystemRoot\\", "%SystemRoot%\\", "\\??\\" + root, root} {
		n := len(base) + len(parent)
		if len(raw) != n+16+len(name) || !strings.EqualFold(raw[:n], base+parent) || !strings.EqualFold(raw[n+16:], name) {
			continue
		}
		tag := raw[n : n+16]
		if _, err := hex.DecodeString(tag); err != nil {
			return ""
		}
		return root + parent + tag + name
	}
	return ""
}

func verifiedImage(path, digest string) bool {
	if !filepath.IsAbs(path) || len(filepath.VolumeName(path)) != 2 {
		return false
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return false
	}
	f := os.NewFile(uintptr(h), path)
	defer f.Close()
	var info windows.ByHandleFileInformation
	var final [1024]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &final[0], uint32(len(final)), 0)
	if err != nil || n >= uint32(len(final)) || !strings.EqualFold(windows.UTF16ToString(final[:n]), "\\\\?\\"+path) ||
		windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		info.FileSizeHigh != 0 || info.FileSizeLow == 0 || info.FileSizeLow > 32<<20 {
		return false
	}
	hash := sha256.New()
	read, err := io.Copy(hash, io.LimitReader(f, int64(info.FileSizeLow)+1))
	return err == nil && read == int64(info.FileSizeLow) && hex.EncodeToString(hash.Sum(nil)) == digest
}

func kernelImageState(system, name, digest string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Services\\"+name, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return "missing"
	}
	if err != nil {
		return "blocked"
	}
	defer k.Close()
	typ, t, e := k.GetIntegerValue("Type")
	start, s, es := k.GetIntegerValue("Start")
	raw, rt, er := k.GetStringValue("ImagePath")
	if e != nil || t != registry.DWORD || typ != 1 || es != nil || s != registry.DWORD || start != 3 ||
		er != nil || rt != registry.SZ && rt != registry.EXPAND_SZ || !verifiedImage(imagePath(system, name, raw), digest) {
		return "blocked"
	}
	return "verified"
}

// userspace/devnode/main.cpp uses DICD_GENERATE_ID with INF class USB.
// This is an instance ID, distinct from the ROOT\USBIP_WIN2\UDE hardware ID.
func validInstance(id string) bool {
	return len(id) == len(instancePrefix)+4 && strings.HasPrefix(id, instancePrefix) && strings.Trim(id[len(instancePrefix):], "0123456789") == ""
}

func deviceID(node windows.DEVINST) string {
	var s [200]uint16 // MAX_DEVICE_ID_LEN
	if node == 0 || getID.Find() != nil {
		return ""
	}
	r, _, _ := getID.Call(uintptr(node), uintptr(unsafe.Pointer(&s[0])), uintptr(len(s)), 0)
	if r != 0 {
		return ""
	}
	return windows.UTF16ToString(s[:])
}

func interfaceName(id, link string) bool {
	if !validInstance(id) {
		return false
	}
	want := "\\\\?\\ROOT#USB#" + id[len(instancePrefix):] + "#{b4030c06-dc5f-4fcc-87eb-e5515a0935c0}"
	return len(want) == len(link) && strings.EqualFold(want, link)
}

func (c *controller) acceptRoot(id, service string, hw []string, item *windows.DevInfoData) bool {
	if c.id != "" || !validInstance(id) || service != "usbip2_ude" || len(hw) != 1 ||
		!strings.EqualFold(hw[0], udeHardware) || item.ClassGUID != usbClass || item.DevInst == 0 {
		return false
	}
	c.id, c.node = id, item.DevInst
	return true
}

const unstable = windows.DN_NEED_RESTART | windows.DN_WILL_BE_REMOVED | windows.DN_QUERY_REMOVE_PENDING |
	windows.DN_QUERY_REMOVE_ACTIVE | windows.DN_DRIVER_BLOCKED | windows.DN_DEVICE_DISCONNECTED | windows.DN_CHILD_WITH_INVALID_ID

func powerState(flags, problem uint32, live bool) string {
	if flags&unstable != 0 {
		return "blocked"
	}
	if flags&windows.DN_STARTED != 0 && flags&windows.DN_HAS_PROBLEM == 0 && problem == 0 && live {
		return "enabled"
	}
	if flags&windows.DN_STARTED == 0 && flags&windows.DN_HAS_PROBLEM != 0 && problem == disabledProblem && !live {
		return "disabled"
	}
	return "blocked"
}

// Check the system-wide set as well as the per-instance link. A second
// interface from a different device class must also prevent the operation.
func uniqueInterface(c controller) bool {
	set, err := windows.SetupDiGetClassDevsEx(&vhciClass, "", 0, windows.DIGCF_PRESENT|windows.DIGCF_DEVICEINTERFACE, 0, "")
	if err != nil {
		return false
	}
	defer set.Close()
	item, e := set.EnumDeviceInfo(0)
	if c.link == "" {
		return errors.Is(e, windows.ERROR_NO_MORE_ITEMS)
	}
	if e != nil || item.DevInst != c.node || item.ClassGUID != usbClass {
		return false
	}
	_, e = set.EnumDeviceInfo(1)
	return errors.Is(e, windows.ERROR_NO_MORE_ITEMS)
}

func readController() controller {
	blocked := controller{state: "blocked"}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return blocked
	}
	ude := kernelImageState(system, "usbip2_ude", udeDigest)
	filter := kernelImageState(system, "usbip2_filter", filterDigest)
	if ude != filter || ude == "blocked" {
		return blocked
	}
	// Include disabled and stale root devices. Never select one of several
	// matching nodes even if just one currently publishes an interface.
	set, err := windows.SetupDiGetClassDevsEx(&usbClass, "ROOT", 0, 0, 0, "")
	if err != nil {
		return blocked
	}
	defer set.Close()
	var c controller
	for i := 0; ; i++ {
		item, e := set.EnumDeviceInfo(i)
		if errors.Is(e, windows.ERROR_NO_MORE_ITEMS) {
			break
		}
		if e != nil {
			return blocked
		}
		prop, pe := set.DeviceRegistryProperty(item, windows.SPDRP_HARDWAREID)
		svc, se := set.DeviceRegistryProperty(item, windows.SPDRP_SERVICE)
		hardware, _ := prop.([]string)
		service, _ := svc.(string)
		match := strings.EqualFold(service, "usbip2_ude")
		for _, v := range hardware {
			match = match || strings.EqualFold(v, udeHardware)
		}
		if !match {
			continue
		}
		id, e := set.DeviceInstanceID(item)
		if ude != "verified" || pe != nil || se != nil || e != nil || deviceID(item.DevInst) != id ||
			!c.acceptRoot(id, service, hardware, item) {
			return blocked
		}
	}
	if c.id == "" {
		if ude == "missing" && uniqueInterface(c) {
			return controller{state: "missing"}
		}
		return blocked
	}
	var problem uint32
	if windows.CM_Get_DevNode_Status(&c.flags, &problem, c.node, 0) != nil {
		return blocked
	}
	links, e := windows.CM_Get_Device_Interface_List(c.id, &vhciClass, windows.CM_GET_DEVICE_INTERFACE_LIST_PRESENT)
	if e == nil && len(links) == 1 && interfaceName(c.id, links[0]) {
		c.link = links[0]
	} else if !errors.Is(e, windows.ERROR_NO_SUCH_DEVICE_INTERFACE) {
		return blocked
	}
	c.state = powerState(c.flags, problem, c.link != "")
	if c.state == "blocked" || !uniqueInterface(c) {
		return blocked
	}
	return c
}

// Inspect returns an opaque, canonical instance ID only for a verified root.
func Inspect() (id string, state string) { c := readController(); return c.id, c.state }

// Idle observes two empty USB/IP lists, PnP children and an interval without
// driver events. It cannot reserve the shared controller against new clients.
func Idle(id string) bool {
	if !validInstance(id) {
		return false
	}
	c := readController()
	return c.id == id && c.state == "enabled" && quiet(c)
}

func applyPower(c controller, enabled bool) bool {
	proc, flags := disableNode, uintptr(disablePersist)
	if enabled {
		proc, flags = enableNode, 0
	}
	if proc.Find() != nil || deviceID(c.node) != c.id {
		return false
	}
	result, _, _ := proc.Call(uintptr(c.node), flags)
	return result == 0 // CR_SUCCESS only. A veto or restart request fails.
}

// SetEnabled only changes a verified, previously inspected root. The caller
// must have separate opt-in for a dedicated controller on a single-use PC.
// usbip-win2 v.0.9.8.1 drivers/ude/vhci.cpp:495-508 accepts query-remove
// and disconnects all ports. Neither Windows nor the public USB/IP ABI
// offers an atomic disable-if-empty operation. Never use on a shared bus.
func SetEnabled(id string, enabled bool) bool {
	if !validInstance(id) || !windows.GetCurrentProcessToken().IsElevated() {
		return false
	}
	powerLock.Lock()
	defer powerLock.Unlock()
	read := func() controller {
		c := readController()
		// The root interface may appear before the new USB hub is started.
		// Wait for it before the owner can issue another controller grant.
		if enabled && c.id == id && c.state == "enabled" && !emptyHub(c.node) {
			return controller{state: "blocked"}
		}
		return c
	}
	return changePower(id, enabled, read, quiet, applyPower, time.Sleep)
}

func changePower(id string, enabled bool, read func() controller, idle func(controller) bool, apply func(controller, bool) bool, wait func(time.Duration)) bool {
	if !validInstance(id) {
		return false
	}
	before, after := "enabled", "disabled"
	if enabled {
		before, after = after, before
	}
	c := read()
	if c.id != id || c.state != before || c.node == 0 {
		return false
	}
	if !enabled && (c.flags&windows.DN_DISABLEABLE == 0 || !idle(c)) {
		return false
	}
	if read() != c || !enabled && !idle(c) || !apply(c, enabled) {
		return false
	}
	// PnP enumeration is asynchronous. Do not retry a mutation, force
	// removal or request a reboot when the new state cannot be confirmed.
	for i := 0; i < 21; i++ {
		if i != 0 {
			wait(100 * time.Millisecond)
		}
		next := read()
		if next.id == id && next.state == after {
			return true
		}
		if next.id != "" && next.id != id {
			return false
		}
	}
	return false
}
