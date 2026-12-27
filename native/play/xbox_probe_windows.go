//go:build amd64

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"unsafe"
)

// SetupAPI supplies the device path. Never accept one from a profile, the
// renderer, a command line option, environment variable or registry override.
// https://github.com/nefarius/ViGEmBus/blob/master/sys/ViGEmBus.inf
var xboxGUID = syscall.GUID{Data1: 0x96e42b22, Data2: 0xf5e9, Data3: 0x42f8, Data4: [8]byte{0xb0, 0x43, 0xed, 0x0f, 0x93, 0x2f, 0x01, 0x4f}}

// SP_DEVICE_INTERFACE_DATA and SP_DEVINFO_DATA have the same x64 layout.
type xboxSetupEntry struct {
	size     uint32
	guid     syscall.GUID
	value    uint32
	reserved uintptr
}

func xboxInterface(system string) (string, string) {
	api := syscall.NewLazyDLL(filepath.Join(system, "setupapi.dll"))
	get := api.NewProc("SetupDiGetClassDevsW")
	enumerate := api.NewProc("SetupDiEnumDeviceInterfaces")
	detail := api.NewProc("SetupDiGetDeviceInterfaceDetailW")
	property := api.NewProc("SetupDiGetDeviceRegistryPropertyW")
	destroy := api.NewProc("SetupDiDestroyDeviceInfoList")
	if get.Find() != nil || enumerate.Find() != nil || detail.Find() != nil || property.Find() != nil || destroy.Find() != nil {
		return "", xboxUnavailable
	}
	devices, _, _ := get.Call(uintptr(unsafe.Pointer(&xboxGUID)), 0, 0, 0x12) // PRESENT | DEVICEINTERFACE
	if syscall.Handle(devices) == syscall.InvalidHandle {
		return "", xboxUnavailable
	}
	defer destroy.Call(devices)
	var iface, info, other xboxSetupEntry
	iface.size = uint32(unsafe.Sizeof(iface))
	info.size = iface.size
	other.size = iface.size
	ok, _, code := enumerate.Call(devices, 0, uintptr(unsafe.Pointer(&xboxGUID)), 0, uintptr(unsafe.Pointer(&iface)))
	if ok == 0 {
		if code == syscall.Errno(259) {
			return "", xboxMissing
		} // ERROR_NO_MORE_ITEMS
		return "", xboxUnavailable
	}
	// Multiple interfaces are ambiguous. Do not select one by enumeration order.
	ok, _, code = enumerate.Call(devices, 0, uintptr(unsafe.Pointer(&xboxGUID)), 1, uintptr(unsafe.Pointer(&other)))
	if ok != 0 || code != syscall.Errno(259) {
		return "", xboxUntrusted
	}
	var pathData [2048]uint16
	pathData[0] = 8 // SP_DEVICE_INTERFACE_DETAIL_DATA_W.cbSize on x64
	var required uint32
	ok, _, _ = detail.Call(devices, uintptr(unsafe.Pointer(&iface)), uintptr(unsafe.Pointer(&pathData)), unsafe.Sizeof(pathData),
		uintptr(unsafe.Pointer(&required)), uintptr(unsafe.Pointer(&info)))
	if ok == 0 || required < 8 || required > uint32(unsafe.Sizeof(pathData)) || required%2 != 0 {
		return "", xboxUnavailable
	}
	devicePath := syscall.UTF16ToString(pathData[2 : required/2])
	if devicePath == "" || iface.guid != xboxGUID {
		return "", xboxUntrusted
	}
	matches := func(key, kind uint32, expected string) bool {
		var buf [512]uint16
		var typ, count uint32
		ok, _, _ := property.Call(devices, uintptr(unsafe.Pointer(&info)), uintptr(key), uintptr(unsafe.Pointer(&typ)),
			uintptr(unsafe.Pointer(&buf)), unsafe.Sizeof(buf), uintptr(unsafe.Pointer(&count)))
		if ok == 0 || typ != kind || count < 2 || count%2 != 0 || count > uint32(unsafe.Sizeof(buf)) {
			return false
		}
		return strings.EqualFold(syscall.UTF16ToString(buf[:count/2]), expected)
	}
	if !matches(4, syscall.REG_SZ, "ViGEmBus") || !matches(1, syscall.REG_MULTI_SZ, "Nefarius\\ViGEmBus\\Gen1") {
		return "", xboxUntrusted
	}
	return devicePath, ""
}

func xboxSystemImage(system, image string) bool {
	const rel = "system32\\drivers\\vigembus.sys"
	path := filepath.Join(system, "drivers", "ViGEmBus.sys")
	for _, allowed := range []string{rel, "\\SystemRoot\\" + rel, "%SystemRoot%\\" + rel, path, "\\??\\" + path} {
		if strings.EqualFold(image, allowed) {
			return true
		}
	}
	return false
}

func xboxService(system string) bool {
	key, _ := syscall.UTF16PtrFromString("SYSTEM\\CurrentControlSet\\Services\\ViGEmBus")
	var service syscall.Handle
	if syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, key, 0, syscall.KEY_QUERY_VALUE, &service) != nil {
		return false
	}
	defer syscall.RegCloseKey(service)
	typeName, _ := syscall.UTF16PtrFromString("Type")
	var serviceType, kind uint32
	size := uint32(unsafe.Sizeof(serviceType))
	if syscall.RegQueryValueEx(service, typeName, nil, &kind, (*byte)(unsafe.Pointer(&serviceType)), &size) != nil ||
		kind != syscall.REG_DWORD || size != 4 || serviceType != 1 {
		return false
	}
	name, _ := syscall.UTF16PtrFromString("ImagePath")
	var raw [512]uint16
	size = uint32(unsafe.Sizeof(raw))
	if syscall.RegQueryValueEx(service, name, nil, &kind, (*byte)(unsafe.Pointer(&raw)), &size) != nil ||
		(kind != syscall.REG_SZ && kind != syscall.REG_EXPAND_SZ) || size < 4 || size%2 != 0 || size > uint32(unsafe.Sizeof(raw)) || raw[size/2-1] != 0 {
		return false
	}
	image := raw[:size/2-1]
	return !slices.Contains(image, 0) && xboxSystemImage(system, syscall.UTF16ToString(image))
}

// Exact x64 ViGEmBus.sys from the signed v1.22.0 distribution (driver
// 1.21.442.0). No installer, alternate binaries or arbitrary driver paths.
// https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0
const xboxDriverSHA256 = "b6d6fa5ca8334368fc366a3e78552efb74eef657061371b2de407aa158b0a11c"

// Return the open read-only file so that the binary cannot be replaced
// between verifying the bytes and opening the associated device interface.
func trustedXboxDriver(system string) *os.File {
	path := filepath.Join(system, "drivers", "ViGEmBus.sys")
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING,
		syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil
	}
	f := os.NewFile(uintptr(h), path)
	var file syscall.ByHandleFileInformation
	if syscall.GetFileInformationByHandle(h, &file) != nil ||
		file.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|syscall.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		file.FileSizeHigh != 0 || file.FileSizeLow == 0 || file.FileSizeLow > 4<<20 {
		f.Close()
		return nil
	}
	hash := sha256.New()
	n, err := io.Copy(hash, f)
	if err != nil || n != int64(file.FileSizeLow) || hex.EncodeToString(hash.Sum(nil)) != xboxDriverSHA256 {
		f.Close()
		return nil
	}
	return f
}

func installedXboxBus() (xboxBus, string) {
	return selectXboxBus(false)
}

// Installation status is read-only and specific to the optional component.
func viiperStatus() string {
	return xboxCheck(func() (xboxBus, string) { return selectXboxBus(true) })
}

func selectXboxBus(viiperOnly bool) (xboxBus, string) {
	if runtime.GOARCH != "amd64" {
		return nil, "unsupported"
	}
	var buffer [512]uint16
	count, _, _ := xboxKernel.NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&buffer)), uintptr(len(buffer)))
	if count == 0 || count >= uintptr(len(buffer)) {
		return nil, xboxUnavailable
	}
	system := syscall.UTF16ToString(buffer[:count])
	if !filepath.IsAbs(system) {
		return nil, xboxUnavailable
	}
	start, status := installedViiper(system)
	if status != "" {
		return nil, status
	}
	if start != nil {
		return newViiperBus(system, start)
	}
	if viiperOnly {
		return nil, xboxMissing
	}
	path, reason := xboxInterface(system)
	if reason != "" {
		return nil, reason
	}
	if !xboxService(system) {
		return nil, xboxUntrusted
	}
	image := trustedXboxDriver(system)
	if image == nil {
		return nil, xboxUntrusted
	}
	defer image.Close()
	caps := syscall.NewLazyDLL(filepath.Join(system, "xinput1_4.dll")).NewProc("XInputGetCapabilities")
	if caps.Find() != nil {
		return nil, xboxUnavailable
	}
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, xboxUntrusted
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE,
		nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, xboxUnavailable
	}
	event, _, _ := xboxNewEvent.Call(0, 1, 0, 0)
	bus := &winXboxBus{handle: handle, event: syscall.Handle(event), caps: caps}
	if event == 0 || !bus.version() {
		bus.close()
		return nil, xboxUnavailable
	}
	return bus, ""
}
