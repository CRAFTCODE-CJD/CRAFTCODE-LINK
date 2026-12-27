//go:build amd64

package main

type gamepad struct {
	Buttons        uint16
	LT, RT         uint8
	LX, LY, RX, RY int16
}

// Standard Gamepad API mapping. Do not copy the Guide button or reserved bits.
func padState(f []int) (gamepad, bool) {
	if len(f) != 7 || f[0] < 0 || f[0] > 65535 || f[5] < 0 || f[5] > 255 || f[6] < 0 || f[6] > 255 {
		return gamepad{}, false
	}
	for _, axis := range f[1:5] {
		if axis < -32767 || axis > 32767 {
			return gamepad{}, false
		}
	}
	var buttons uint16
	for i, bit := range [...]uint16{0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, 0, 0, 0x20, 0x10, 0x40, 0x80, 1, 2, 4, 8} {
		if f[0]&(1<<i) != 0 {
			buttons |= bit
		}
	}
	return gamepad{buttons, uint8(f[5]), uint8(f[6]), int16(f[1]), int16(-f[2]), int16(f[3]), int16(-f[4])}, true
}
