package main

import (
	"strings"
	"testing"
)

func TestPointerFrameIsLocalAndOptional(t *testing.T) {
	for _, mode := range []string{"pointer", "both", "actions", "pad", "overlay", "release", "seats", "xbox-check"} {
		setup, ok := parseSetup([]byte(`{"mode":"` + mode + `","slot":1,"confirm":true,"windowFrame":true}` + "\n"))
		allow := mode == "pointer" || mode == "both"
		if ok != allow || ok && !setup.WindowFrame {
			t.Fatal(mode)
		}
	}
	setup, ok := parseSetup([]byte(`{"mode":"both","slot":1,"confirm":true}` + "\n"))
	if !ok || setup.WindowFrame {
		t.Fatal("old client-only setup")
	}
}

func guestUnit(pixel, extent int) int { return (pixel*65535 + extent/2) / extent }
func TestPointerClientCroppedWGC(t *testing.T) {
	for _, extent := range []int{2, 1279, 1920, 2560, 3840, 8192, 32767} {
		for p := 0; p < extent; p++ {
			if normalizedPixel(guestUnit(p, extent), extent) != p {
				t.Fatal(extent, p)
			}
		}
		if normalizedPixel(65535, extent) != extent-1 {
			t.Fatal("exclusive edge")
		}
	}
	g := pointerGeometry{width: 2560, height: 1440}
	point, ok := g.mapPoint(32768, 32768)
	if !ok || point != 1280|720<<16 {
		t.Fatal("QHD centre")
	}
	if _, ok = g.mapPoint(65536, 0); ok {
		t.Fatal("out of range")
	}
	// At fractional CSS scale, just above the client is still outside.
	g = pointerGeometry{width: 1280, height: 720, frameWidth: 1280, frameHeight: 750, top: 30, clientWidth: 1280, clientHeight: 720}
	if _, ok = g.mapPoint(32768, guestUnit(30, 750)-1); ok {
		t.Fatal("caption rounded into game")
	}
	if _, ok = g.mapPoint(32768, guestUnit(30, 750)); !ok {
		t.Fatal("first client row lost")
	}
}

func TestPointerWindowPerMonitorSystemAndUnaware(t *testing.T) {
	const pm2 = ^uintptr(3)
	const previous = uintptr(23)
	// 1920x1080 displayed at 150%, including a 48px caption and borders.
	// The logical receiving surface can use an entirely different scale.
	for _, test := range []struct {
		context uintptr
		w, h    int
	}{
		{pm2, 1920, 1080}, {^uintptr(2), 1920, 1080}, {^uintptr(1), 1600, 900}, {^uintptr(0), 1280, 720},
	} {
		current := previous
		frames := 0
		api := pointerMetrics{
			awareness: func(w uintptr) uintptr {
				if w != 17 {
					t.Fatal("foreign window")
				}
				return test.context
			},
			set: func(next uintptr) uintptr { old := current; current = next; return old },
			client: func(w uintptr) (rect, bool) {
				if current == pm2 {
					return rect{0, 0, 1920, 1080}, true
				}
				if current != test.context || w != 17 {
					t.Fatal("wrong context")
				}
				return rect{0, 0, int32(test.w), int32(test.h)}, true
			},
			frame: func(w uintptr) (rect, int32, int32, bool) {
				if current != pm2 || w != 17 {
					t.Fatal("wrong frame context")
				}
				frames++
				return rect{-2400, -200, -464, 936}, -2392, -152, true
			},
		}
		g, ok := pointerGeometryFor(17, false, api)
		if !ok || current != previous || frames != 0 || g.width != test.w || g.height != test.h {
			t.Fatal("client context")
		}
		g, ok = pointerGeometryFor(17, true, api)
		if !ok || current != previous || frames != 1 {
			t.Fatal("frame context")
		}
		for _, p := range [][2]int{{8, 48}, {968, 588}, {1927, 1127}, {0, 0}, {8, 47}, {7, 48}, {1928, 48}, {8, 1128}} {
			point, inside := g.mapPoint(guestUnit(p[0], 1936), guestUnit(p[1], 1136))
			valid := p[0] >= 8 && p[0] < 1928 && p[1] >= 48 && p[1] < 1128
			expected := (p[0]-8)*test.w/1920 | ((p[1]-48)*test.h/1080)<<16
			if inside != valid || valid && int(point) != expected {
				t.Fatal(test, p, point, inside)
			}
		}
	}
}

func TestPointerDPIErrorsAlwaysRestoreThread(t *testing.T) {
	for _, fail := range strings.Fields("context set client pm frame restore") {
		current := uintptr(110)
		api := pointerMetrics{
			awareness: func(uintptr) uintptr {
				if fail == "context" {
					return 0
				}
				return 111
			},
			set: func(next uintptr) uintptr {
				old := current
				if fail == "set" && next == 111 || fail == "pm" && next == ^uintptr(3) {
					return 0
				}
				current = next
				if fail == "restore" && next == 110 {
					return 0
				}
				return old
			},
			client: func(uintptr) (rect, bool) { return rect{0, 0, 1280, 720}, fail != "client" },
			frame:  func(uintptr) (rect, int32, int32, bool) { return rect{0, 0, 1280, 720}, 0, 0, fail != "frame" },
		}
		if _, ok := pointerGeometryFor(17, true, api); ok || current != 110 {
			t.Fatal(fail)
		}
	}
}

func TestPointerDragEndsAtFrameAndRequiresFreshPress(t *testing.T) {
	var tr turn
	for _, e := range []struct {
		mask   int
		inside bool
		want   int
	}{
		{1, true, 1}, {1, false, 0}, {1, true, 0}, {3, true, 2}, {2, true, 2}, {0, true, 0},
		{2, false, 0}, {2, true, 0}, {0, false, 0}, {3, true, 3}, {7, false, 4}, {7, true, 4}, {4, true, 4}, {5, true, 5},
	} {
		if got := tr.filterButtons(e.mask, e.inside); got != e.want {
			t.Fatal(e, got)
		}
	}
}
