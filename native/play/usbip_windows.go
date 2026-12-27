//go:build amd64

package main

// usbip-win2 v.0.9.8.1 x64. Both service images were checked against
// the signed setup payload. Never attach to a different virtual controller.
import (
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const udeHash = "abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a"
const filterHash = "b93a5fc3c23d56f9b49634742374e32f269e53f764caa2d5fcb43e3259f7eced"

func usbipDriverPath(system, name, image string) string {
	// Accept only the standard x64 isolated Windows DriverStore form, with
	// exactly one INF directory. Do not follow user-supplied environment names.
	const store = "System32\\DriverStore\\FileRepository\\"
	dir := name + ".inf_amd64_"
	for _, prefix := range []string{"\\SystemRoot\\", "%SystemRoot%\\", "\\??\\" + filepath.Dir(system) + "\\", filepath.Dir(system) + "\\"} {
		head := prefix + store + dir
		tail := "\\" + name + ".sys"
		if len(image) != len(head)+16+len(tail) || !strings.EqualFold(image[:len(head)], head) || !strings.EqualFold(image[len(head)+16:], tail) {
			continue
		}
		key := image[len(head) : len(head)+16]
		if _, err := hex.DecodeString(key); err != nil {
			return ""
		}
		return filepath.Join(system, "DriverStore", "FileRepository", dir+key, name+".sys")
	}
	return ""
}

func usbipImage(system, name, expected string) string {
	service, err := registry.OpenKey(registry.LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Services\\"+name, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return "missing"
	}
	if err != nil {
		return "unknown"
	}
	defer service.Close()
	typ, kind, err := service.GetIntegerValue("Type")
	if err != nil || typ != 1 || kind != registry.DWORD {
		return "untrusted"
	}
	image, _, err := service.GetStringValue("ImagePath")
	if err != nil {
		return "untrusted"
	}
	path := usbipDriverPath(system, name, image)
	file := pinComponent(path, expected, 0)
	if file == nil {
		return "untrusted"
	}
	file.Close()
	return "ready"
}

func usbipDevice() string {
	guid := windows.GUID{Data1: 0xb4030c06, Data2: 0xdc5f, Data3: 0x4fcc, Data4: [8]byte{0x87, 0xeb, 0xe5, 0x51, 0x5a, 0x09, 0x35, 0xc0}}
	devices, err := windows.SetupDiGetClassDevsEx(&guid, "", 0, windows.DIGCF_PRESENT|windows.DIGCF_DEVICEINTERFACE, 0, "")
	if err != nil {
		return "unknown"
	}
	defer devices.Close()
	item, err := devices.EnumDeviceInfo(0)
	if errors.Is(err, windows.ERROR_NO_MORE_ITEMS) {
		return "missing"
	}
	if err != nil {
		return "unknown"
	}
	if _, err = devices.EnumDeviceInfo(1); !errors.Is(err, windows.ERROR_NO_MORE_ITEMS) {
		return "untrusted"
	}
	service, e1 := devices.DeviceRegistryProperty(item, windows.SPDRP_SERVICE)
	raw, e2 := devices.DeviceRegistryProperty(item, windows.SPDRP_HARDWAREID)
	ids, ok := raw.([]string)
	if e1 != nil || e2 != nil || service != "usbip2_ude" || !ok || len(ids) != 1 || !strings.EqualFold(ids[0], "ROOT\\USBIP_WIN2\\UDE") {
		return "untrusted"
	}
	id, err := devices.DeviceInstanceID(item)
	if err != nil || id == "" {
		return "unknown"
	}
	interfaces, err := windows.CM_Get_Device_Interface_List(id, &guid, windows.CM_GET_DEVICE_INTERFACE_LIST_PRESENT)
	if err != nil || len(interfaces) != 1 {
		return "untrusted"
	}
	return "ready"
}

func usbipState(device, ude, filter string) string {
	if device == "unknown" || ude == "unknown" || filter == "unknown" {
		return "unknown"
	}
	if device == "missing" && ude == "missing" && filter == "missing" {
		return "missing"
	}
	if device == "ready" && ude == "ready" && filter == "ready" {
		return "ready"
	}
	return "untrusted"
}
func usbipStatus() string {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return "unknown"
	}
	return usbipState(usbipDevice(), usbipImage(system, "usbip2_ude", udeHash), usbipImage(system, "usbip2_filter", filterHash))
}
