//go:build amd64

// Dedicated playtest-only executable. No network, renderer, updater, user
// preferences, window input or arbitrary commands in the privileged process.
package main

import (
	"craftcode.link/play/internal/padpower"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"os"
)

func run(args []string) int {
	if len(args) == 1 {
		switch args[0] {
		case "--service":
			if yes, err := svc.IsWindowsService(); err == nil && yes && svc.Run(padpower.ServiceName, padpower.Handler{}) == nil {
				return 0
			}
		case "--hold":
			return padpower.HandleLease()
		case "--recover":
			return padpower.RecoverLease()
		}
		return 1
	}
	if len(args) != 3 || !windows.GetCurrentProcessToken().IsElevated() ||
		(args[0] != "--enroll" && args[0] != "--remove") || (args[1] != "ru" && args[1] != "en") ||
		args[2] == "" || args[2] != padpower.LocalSID() {
		return 1
	}
	setup := args[0] == "--enroll"
	msg := "Удалить службу LINK Playtest для управления питанием USB/IP? Если LINK отключил контроллер, он будет включён снова. Драйвер останется в Windows."
	if args[1] == "en" {
		msg = "Remove the LINK Playtest USB/IP power service? The controller will be re-enabled if LINK disabled it. The driver will remain installed."
	}
	if setup {
		msg = "Использовать USB/IP исключительно для LINK на этом компьютере? Установится служба Windows с запуском по требованию. Она сможет отключать виртуальный контроллер usbip-win2. Другие программы могут потерять подключения. Если они тоже используют USB/IP, выберите «Нет»."
		if args[1] == "en" {
			msg = "Reserve USB/IP exclusively for LINK on this PC? This installs an on-demand Windows service that can disable the usbip-win2 controller. Other apps may lose connections. Choose No if they also use USB/IP."
		}
	}
	title, _ := windows.UTF16PtrFromString("CRAFTCODE LINK Playtest · USB/IP")
	text, _ := windows.UTF16PtrFromString(msg)
	yes, err := windows.MessageBox(0, text, title, windows.MB_YESNO|windows.MB_ICONWARNING|windows.MB_DEFBUTTON2|windows.MB_SETFOREGROUND)
	if err != nil || yes != 6 {
		return 2
	}
	if !padpower.Configure(setup, args[2]) {
		return 1
	}
	return 0
}

func main() { os.Exit(run(os.Args[1:])) }
