//go:build amd64

package main

import "testing"

func TestPadLayout(t *testing.T) {
	v, ok := padState([]int{65535, -32767, 32767, 7, -46, 128, 255})
	if !ok || v.Buttons != 0xf3ff || v.LT != 128 || v.RT != 255 || v.LX != -32767 || v.LY != -32767 || v.RX != 7 || v.RY != 46 {
		t.Fatal("pad mapping")
	}
	for _, bad := range [][]int{{}, {1}, {-1, 0, 0, 0, 0, 0, 0}, {0, 0, 0, 0, 32768, 0, 0}, {1, 0, 0, 0, 0, 0, 256}} {
		if _, ok := padState(bad); ok {
			t.Fatal("malformed pad")
		}
	}
}
