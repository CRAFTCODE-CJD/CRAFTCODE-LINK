package main

import (
	"strings"
	"syscall"
	"unsafe"
)

var imageName = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryFullProcessImageNameW")

// Use only the handle already verified by target.Select. Keep the path out
// of the protocol and logs. No process enumeration, module or memory access.
func selectedApplication(h syscall.Handle) string {
	if h == 0 || h == syscall.InvalidHandle || imageName.Find() != nil {
		return ""
	}
	var path [32768]uint16
	size := uint32(len(path))
	ok, _, _ := imageName.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&path)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || size == 0 || size >= uint32(len(path)) {
		return ""
	}
	for i := int(size) - 1; i >= 0; i-- {
		if path[i] == '\\' || path[i] == '/' {
			return syscall.UTF16ToString(path[i+1 : size])
		}
	}
	return ""
}

// Compatibility precaution for standard game names, not an assertion that
// a game is safe for remote input. Ordinary capture never uses this helper.
func selectedWindowPolicy(mode string, h syscall.Handle, lookup func(syscall.Handle) string) string {
	if mode == "release" {
		return ""
	}
	const deny = "view-only"
	name := strings.ToLower(lookup(h))
	stem, ok := strings.CutSuffix(name, ".exe")
	if !ok || stem == "" || strings.ContainsAny(stem, "\\/:\x00") {
		return deny
	}
	// Unlike window messages, XInput is a system device. Do not offer it
	// for known browsers, launchers, document viewers or the Windows shell.
	// The separate window-class gate also covers browser-derived apps.
	if mode == "pad" || mode == "xbox-check" {
		switch stem {
		case "chrome", "chrome_proxy", "chromium", "msedge", "msedgewebview2", "msedge_proxy", "iexplore",
			"firefox", "waterfox", "librewolf", "floorp", "tor", "vivaldi", "opera", "brave", "yandex", "browser",
			"searchui", "sihost", "lockapp", "ctfmon", "tabtip", "osk", "magnify", "narrator", "runtimebroker",
			"steam", "steamwebhelper", "eadesktop", "epicgameslauncher", "battle.net", "galaxyclient", "discord",
			"notepad", "wordpad", "winword", "excel", "powerpnt", "outlook", "acrord32", "acrobat", "code", "devenv":
			return deny
		}
	}
	// Exclude the desktop, shell, command interpreters, system settings,
	// sign-in, credential prompts, installers and LINK's own controls.
	switch stem {
	case "explorer", "shellexperiencehost", "startmenuexperiencehost", "searchhost", "searchapp", "textinputhost",
		"dwm", "winlogon", "logonui", "consent", "credentialuibroker", "credwiz", "useraccountcontrolsettings",
		"taskmgr", "control", "systemsettings", "systemsettingsadminflows", "applicationframehost", "securityhealthsystray", "sechealthui",
		"mmc", "msconfig", "regedit", "regedt32", "msiexec", "setup", "installer", "uninstall", "rundll32", "dllhost",
		"cmd", "powershell", "powershell_ise", "pwsh", "conhost", "openconsole", "windowsterminal", "wt", "mshta", "wscript", "cscript", "wsl",
		"bash", "mintty", "putty", "wezterm-gui", "alacritty", "conemu", "conemu64", "hyper", "mstsc", "msrdc",
		"msra", "quickassist", "raserver", "rahelper", "msrdcw", "remotehelp", "remotehelpwin32",
		"anydesk", "teamviewer", "teamviewerqs", "teamviewer_desktop", "rustdesk", "remotepc",
		"craftcode-link", "craftcode link", "link-play", "electron":
		return deny
	}
	if restrictedGame(name) {
		return deny
	}
	return ""
}
