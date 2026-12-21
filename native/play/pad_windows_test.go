package main

import (
	"testing"
	"unsafe"
)

func TestPadLayoutAndPhysicalPriority(t *testing.T) {
	if unsafe.Sizeof(report{}) != 24 || unsafe.Sizeof(gamepad{}) != 12 {
		t.Fatal("wire layout")
	}
	if mask := availablePads(func(slot int) bool { return slot != 1 && slot != 3 }); mask != 10 {
		t.Fatal("occupied seats offered")
	}
	v, ok := padState([]int{65535, -32767, 32767, 7, -46, 128, 255})
	if !ok || v.Buttons != 0xf3ff || v.LT != 128 || v.RT != 255 || v.LX != -32767 || v.LY != -32767 || v.RX != 7 || v.RY != 46 {
		t.Fatal("pad mapping")
	}
	for _, bad := range [][]int{{}, {1}, {-1, 0, 0, 0, 0, 0, 0}, {0, 0, 0, 0, 32768, 0, 0}, {1, 0, 0, 0, 0, 0, 256}} {
		if _, ok := padState(bad); ok {
			t.Fatal("malformed pad")
		}
	}
	for _, other := range []string{"#32770", "Edit", "CabinetWClass", "Chrome_WidgetWin_1", "Progman", "ConsoleWindowClass", ""} {
		if gameClass(other) {
			t.Fatal("accepted non-game window")
		}
	}
}
