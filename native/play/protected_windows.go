package main

import (
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// Match common protected titles locally. This is a conservative compatibility
// policy, not a way to determine whether a game is safe. No hooking, service
// queries or process handles. Only a yes/no result leaves this helper.
func restrictedGame(name string) bool {
	stem, ok := strings.CutSuffix(strings.ToLower(name), ".exe")
	if !ok {
		return false
	}
	for _, prefix := range []string{"r5apex", "battlefield", "fortniteclient-", "valorant-win", "rainbowsix_", "destiny2_"} {
		if strings.HasPrefix(stem, prefix) {
			return true
		}
	}
	base, _, _ := strings.Cut(stem, "_")
	switch strings.TrimSuffix(base, "trial") {
	case "apexlegends", "apex legends", "bf1942", "bfv", "bf2", "bf2142", "bfbc2game", "bf3", "bf4", "bfh", "bf1", "bf5", "bf2042", "bf6",
		"fortnitelauncher", "fortniteclient", "valorant", "rainbowsix", "rainbowsixgame", "cs2", "destiny2", "cod", "cod22", "cod23", "cod24", "cod25", "tslgame", "overwatch", "overwatch2", "league of legends":
		return true
	}
	return false
}

// Only while checking or granting *system-wide* access. Read executable
// basenames from the process snapshot, never record a list or inspect memory.
func gameStatus() string {
	h, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return "blocked"
	}
	defer syscall.CloseHandle(h)
	var p syscall.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	if syscall.Process32First(h, &p) != nil {
		return "blocked"
	}
	for {
		if restrictedGame(syscall.UTF16ToString(p.ExeFile[:])) {
			return "protected"
		}
		err = syscall.Process32Next(h, &p)
		if err == syscall.ERROR_NO_MORE_FILES {
			return "ok"
		}
		if err != nil {
			return "blocked"
		}
	}
}

func gameGuard() func() bool {
	return guardedGameClock(gameStatus, time.Now)
}
func guardedGameClock(check func() string, now func() time.Time) func() bool {
	var next time.Time
	var blocked bool
	return func() bool {
		if !blocked && !now().Before(next) {
			blocked = check() != "ok"
			next = now().Add(400 * time.Millisecond)
		}
		return blocked
	}
}
