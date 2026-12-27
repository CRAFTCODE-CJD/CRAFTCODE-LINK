//go:build amd64

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestUsbipAcceptedPaths(t *testing.T) {
	system := "C:\\Windows\\System32"
	for _, name := range []string{"usbip2_ude", "usbip2_filter"} {
		tail := "System32\\DriverStore\\FileRepository\\" + name + ".inf_amd64_aabbccdd00112233\\" + name + ".sys"
		for _, root := range []string{"\\SystemRoot\\", "%SystemRoot%\\", "C:\\Windows\\", "\\??\\C:\\Windows\\"} {
			if got := usbipDriverPath(system, name, root+tail); got != "C:\\Windows\\"+tail {
				t.Fatal(got)
			}
		}
		for _, path := range []string{"C:\\Temp\\" + tail, "\\\\example\\" + tail, "\\SystemRoot\\" + strings.Replace(tail, "aabbccdd", "..\\abcde", 1), "\\SystemRoot\\" + tail + ".exe", "\\SystemRoot\\" + strings.Replace(tail, "amd64", "arm64", 1)} {
			if usbipDriverPath(system, name, path) != "" {
				t.Fatal(path)
			}
		}
	}
	for _, v := range []string{"ready", "missing", "untrusted", "unknown"} {
		for _, u := range []string{"ready", "missing", "untrusted", "unknown"} {
			for _, w := range []string{"ready", "missing", "untrusted", "unknown"} {
				state := usbipState(v, u, w)
				if (state == "ready" || state == "missing") && (v != state || u != state || w != state) {
					t.Fatal("partial driver accepted")
				}
			}
		}
	}
}
func TestViiperImageAndEnvironment(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "viiper.exe")
	bytes := []byte("test")
	sum := sha256.Sum256(bytes)
	pin := hex.EncodeToString(sum[:])
	if err := os.WriteFile(path, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	f := pinComponent(path, pin, int64(len(bytes)))
	if f == nil {
		t.Fatal("exact image not pinned")
	}
	if os.WriteFile(path, []byte("swap"), 0600) == nil {
		t.Error("could overwrite pinned image")
	}
	f.Close()
	if pinComponent(path, viiperHash, 4) != nil || pinComponent(path, pin, 5) != nil {
		t.Fatal("wrong pin")
	}
	link := filepath.Join(dir, "other.exe")
	if err := os.Link(path, link); err == nil && pinComponent(path, pin, 4) != nil {
		t.Fatal("hardlink accepted")
	}
	t.Setenv("VIIPER_API_ADDR", "0.0.0.0:1")
	t.Setenv("VIIPER_CONFIG", "foreign")
	usb, api, ok := viiperAddresses()
	if !ok || usb == api || !strings.HasPrefix(api, "127.0.0.1:") || !strings.HasPrefix(usb, "127.0.0.1:") {
		t.Fatal("listener addresses")
	}
	env := string(utf16.Decode(viiperEnvironment("C:\\Windows\\System32", dir, usb, api, true)))
	for _, s := range []string{"PATH=", "VIIPER_API_REQUIRE_LOCALHOST_AUTH=true", "VIIPER_API_ADDR=" + api, "VIIPER_USB_ADDR=" + usb, "VIIPER_API_AUTO_ATTACH_LOCAL_CLIENT=true", "VIIPER_UPDATE_NOTIFY=none"} {
		if !strings.Contains(env, "\x00"+s+"\x00") {
			t.Fatal("env", s)
		}
	}
	if strings.Contains(env, "foreign") || strings.Contains(env, "0.0.0.0") {
		t.Fatal("inherited config")
	}
}
