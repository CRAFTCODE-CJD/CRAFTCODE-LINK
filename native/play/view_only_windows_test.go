package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestViewOnlyBeforeOverlayAndDevice(t *testing.T) {
	const owner syscall.Handle = 17
	for _, mode := range []string{"overlay", "seats", "xbox-check", "pad", "pointer", "actions", "both"} {
		for _, name := range []string{
			"r5apex.exe", "R5APEX_DX12.EXE", "Apex Legends.exe", "BF6.exe", "bf2042.exe", "bf5.exe", "BF1Trial.exe",
			"BF4_x86.exe", "Battlefield 6.exe", "bf3.exe", "bfh.exe", "bfbc2game.exe", "", "unknown", ".exe",
			"cmd.exe", "powershell.exe", "WindowsTerminal.exe", "regedit.exe", "explorer.exe", "LogonUI.exe", "CredentialUIBroker.exe", "msiexec.exe", "CRAFTCODE-LINK.exe",
			"MSRA.exe", "QuickAssist.exe", "RAServer.exe", "RAHelper.exe", "mstsc.exe", "msrdc.exe", "msrdcw.exe",
			"RemoteHelp.exe", "RemoteHelpWin32.exe", "AnyDesk.exe", "TeamViewer.exe", "TeamViewerQS.exe", "TeamViewer_Desktop.exe", "RustDesk.exe", "RemotePC.exe",
		} {
			calls := 0
			status := selectedWindowPolicy(mode, owner, func(h syscall.Handle) string {
				if h != owner {
					t.Fatal("unselected owner")
				}
				calls++
				return name
			})
			if status != "view-only" || calls != 1 {
				t.Errorf("%s %q gave %q", mode, name, status)
			}
		}
		for _, name := range []string{"LINK.PlayTest.exe", "Local Co-op.exe", "test_bf1.exe", "ApexPuzzle.exe", "Игра.exe"} {
			if selectedWindowPolicy(mode, owner, func(syscall.Handle) string { return name }) != "" {
				t.Errorf("unrelated name %q", name)
			}
		}
	}
}

// Only the application-name filter is under test. Identity, integrity,
// window class, focus and explicit consent remain independent gates.
func TestLocalGamesAndEditorsKeepWindowInput(t *testing.T) {
	for _, name := range []string{"Heroes3.exe", "Heroes3 HD.exe", "UnrealEditor.exe", "UE4Editor.exe"} {
		for _, mode := range []string{"seats", "pointer", "actions", "both"} {
			if got := selectedWindowPolicy(mode, 17, func(syscall.Handle) string { return name }); got != "" {
				t.Errorf("%s %s unexpectedly blocked: %q", name, mode, got)
			}
		}
	}
}

func TestViewOnlyNeverPreventsRelease(t *testing.T) {
	if selectedWindowPolicy("release", 0, func(syscall.Handle) string { t.Fatal("queried owner name during cleanup"); return "" }) != "" {
		t.Fatal("cleanup denied")
	}
}

func TestControllerUnavailableInBrowserOrDesktopApp(t *testing.T) {
	for _, name := range []string{"chrome.exe", "MSEdge.exe", "Firefox.exe", "brave.exe", "browser.exe", "Notepad.exe", "code.exe", "steam.exe"} {
		for _, mode := range []string{"pad", "xbox-check", "both", "pointer", "actions", "overlay"} {
			got := selectedWindowPolicy(mode, 1, func(syscall.Handle) string { return name })
			if (got == "view-only") != (mode == "pad" || mode == "xbox-check") {
				t.Fatal(name, mode, got)
			}
		}
	}
}

func TestSelectedApplicationReturnsOnlyOwnExecutableName(t *testing.T) {
	if selectedApplication(0) != "" {
		t.Fatal("unexpected owner")
	}
	// Same limited handle as the selected window, scoped to this test.
	h, err := syscall.OpenProcess(0x1000|0x100000, false, uint32(os.Getpid()))
	if err != nil {
		t.Fatal("own process query failed")
	}
	defer syscall.CloseHandle(h)
	path, err := os.Executable()
	if err != nil || !strings.EqualFold(selectedApplication(h), filepath.Base(path)) {
		t.Fatal("wrong basename")
	}
}
