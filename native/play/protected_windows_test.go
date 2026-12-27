package main

import (
	"testing"
	"time"
)

func TestRestrictedGameSession(t *testing.T) {
	for _, name := range []string{"bf2042.exe", "BF6Trial.exe", "R5APEX_DX12.exe", "FortniteClient-Win64-Shipping.exe", "VALORANT-Win64-Shipping.exe", "CS2.exe", "RainbowSix_Vulkan.exe"} {
		if !restrictedGame(name) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"Brotato.exe", "coop.exe", "bf6-tool.exe", "MyApexLegends.exe", "Heroes3.exe", "cs2.txt"} {
		if restrictedGame(name) {
			t.Fatal(name)
		}
	}
	for _, reason := range []string{"protected", "blocked"} {
		calls := 0
		now := time.Now()
		guard := guardedGameClock(func() string {
			calls++
			if calls == 2 {
				return reason
			}
			return "ok"
		}, func() time.Time { return now })
		if guard() || guard() || calls != 1 {
			t.Fatal("unthrottled guard")
		}
		now = now.Add(401 * time.Millisecond)
		if !guard() {
			t.Fatal("missed game")
		}
		now = now.Add(time.Hour)
		if !guard() || calls != 2 {
			t.Fatal("grant resumed after denial")
		}
	}
}
