//go:build amd64

package padpower

// Synthetic device identity, ABI replies and PnP transitions only. These
// tests never open an interface, enumerate devices or call a power API.
import (
	"encoding/binary"
	"errors"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestPowerStrictInstance(t *testing.T) {
	const id = "ROOT\\USB\\0017"
	const link = "\\\\?\\root#usb#0017#{b4030c06-dc5f-4fcc-87eb-e5515a0935c0}"
	if !validInstance(id) || !interfaceName(id, link) {
		t.Fatal("valid root and interface")
	}
	for _, bad := range []string{"", "ROOT\\USB\\", "ROOT\\USB\\009", "ROOT\\USB\\00010", "ROOT\\USB\\123A", udeHardware,
		"ROOT\\USB\\000*", "ROOT\\USB\\00\x000", "ROOT\\USB\\٠١", "ROOT\\USB\\0001\\", "PCI\\USB\\0017", "root\\usb\\0017", link} {
		if validInstance(bad) || interfaceName(bad, link) {
			t.Fatalf("invalid instance %q", bad)
		}
	}
	for _, bad := range []string{link + "\\x", strings.Replace(link, "0017", "0018", 1), strings.Replace(link, "b403", "b404", 1),
		strings.Replace(link, "root", "ROOTX", 1), strings.Replace(link, "?", "house", 1), id, ""} {
		if interfaceName(id, bad) {
			t.Fatal("interface not bound to unique instance")
		}
	}
}

func TestPowerSingleKnownRoot(t *testing.T) {
	root := &windows.DevInfoData{ClassGUID: usbClass, DevInst: 77}
	valid := []string{udeHardware}
	const first = "ROOT\\USB\\0017"
	const other = "ROOT\\USB\\0018"
	var c controller
	if c.acceptRoot(first, "other", valid, root) ||
		c.acceptRoot(first, "usbip2_ude", []string{udeHardware, "other"}, root) ||
		c.acceptRoot(first, "usbip2_ude", nil, root) ||
		c.acceptRoot(first, "usbip2_ude", valid, &windows.DevInfoData{ClassGUID: vhciClass, DevInst: 77}) ||
		!c.acceptRoot(first, "usbip2_ude", valid, root) ||
		c.acceptRoot(other, "usbip2_ude", valid, &windows.DevInfoData{ClassGUID: usbClass, DevInst: 78}) ||
		c.id != first || c.node != 77 {
		t.Fatal("ambiguous device selection")
	}
}

func TestPowerDriversOnlyInPinnedStore(t *testing.T) {
	const system = "C:\\Windows\\System32"
	const file = "System32\\DriverStore\\FileRepository\\usbip2_ude.inf_amd64_aabbccddeeff1234\\usbip2_ude.sys"
	for _, base := range []string{"\\SystemRoot\\", "%SystemRoot%\\", "C:\\Windows\\", "\\??\\C:\\Windows\\"} {
		if got := imagePath(system, "usbip2_ude", base+file); got != "C:\\Windows\\"+file {
			t.Fatal(got)
		}
	}
	official := "\\SystemRoot\\" + file
	for _, bad := range []string{"", file, official + " ", official + ":alternate", strings.Replace(official, "aabb", "..\\a", 1),
		strings.Replace(official, "amd64", "arm64", 1), strings.Replace(official, "1234", "q000", 1),
		"C:\\Other\\" + file, "\\\\host\\share\\" + file, "%TEMP%\\" + file, strings.ReplaceAll(official, "ude", "filter")} {
		if imagePath(system, "usbip2_ude", bad) != "" {
			t.Fatal("untrusted service path", bad)
		}
	}
}

func TestPowerTransitionStatus(t *testing.T) {
	for _, c := range []struct {
		flags, problem uint32
		live           bool
		state          string
	}{
		{windows.DN_STARTED, 0, true, "enabled"},
		{windows.DN_HAS_PROBLEM, 22, false, "disabled"},
		{windows.DN_STARTED, 0, false, "blocked"},
		{windows.DN_STARTED | windows.DN_HAS_PROBLEM, 22, true, "blocked"},
		{windows.DN_STARTED, 28, true, "blocked"},
		{windows.DN_HAS_PROBLEM, 22, true, "blocked"},
		{windows.DN_HAS_PROBLEM, 32, false, "blocked"},
		{0, 22, false, "blocked"},
		{windows.DN_HAS_PROBLEM | windows.DN_NEED_RESTART, 22, false, "blocked"},
		{windows.DN_STARTED | windows.DN_WILL_BE_REMOVED, 0, true, "blocked"},
		{windows.DN_STARTED | windows.DN_QUERY_REMOVE_PENDING, 0, true, "blocked"},
		{windows.DN_STARTED | windows.DN_QUERY_REMOVE_ACTIVE, 0, true, "blocked"},
	} {
		if got := powerState(c.flags, c.problem, c.live); got != c.state {
			t.Fatal(c, got)
		}
	}
}

func TestPowerGETOnly(t *testing.T) {
	if importBytes != 1136 || eventBytes != 1144 || getImported != 0x22e008 || getPersistent != 0x22e010 {
		t.Fatal("unsupported ABI")
	}
	for _, c := range []struct {
		name             string
		now, size, saved uint32
		value            []byte
		first, second    error
		empty            bool
	}{
		{"empty", 4, 1136, 4, make([]byte, 4), nil, nil, true},
		{"absent", 4, 1136, 0, nil, nil, windows.ERROR_FILE_NOT_FOUND, true},
		{"bad absence", 4, 1136, 2, nil, nil, windows.ERROR_FILE_NOT_FOUND, false},
		{"unavailable", 4, 1136, 0, nil, nil, windows.ERROR_ACCESS_DENIED, false},
		{"persistent", 4, 1136, 4, []byte{97, 0, 0, 0}, nil, nil, false},
		{"odd", 4, 1136, 3, make([]byte, 4), nil, nil, false},
		{"short", 4, 1136, 2, make([]byte, 4), nil, nil, false},
		{"large", 4, 1136, 128, nil, nil, windows.ERROR_MORE_DATA, false},
		{"wrong driver", 4, 1132, 4, make([]byte, 4), nil, nil, false},
		{"imported", 1136, 1136, 4, make([]byte, 4), nil, nil, false},
		{"truncated", 0, 1136, 4, make([]byte, 4), nil, nil, false},
		{"access denied", 4, 1136, 4, make([]byte, 4), windows.ERROR_ACCESS_DENIED, nil, false},
		{"ambiguous", 4, 1136, 4, make([]byte, 4), errors.New("bad result"), nil, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			calls := 0
			got := listsEmpty(func(code uint32, in, out []byte) (uint32, error) {
				calls++
				switch code {
				case 0x22e008:
					if calls != 1 || len(in) != 4 || binary.LittleEndian.Uint32(in) != 1136 || len(out) != 1136 {
						t.Fatal("wrong imported request")
					}
					binary.LittleEndian.PutUint32(out, c.size)
					return c.now, c.first
				case 0x22e010:
					if calls != 2 || len(in) != 0 || len(out) != 4 {
						t.Fatal("wrong persistent request")
					}
					copy(out, c.value)
					return c.saved, c.second
				default:
					t.Fatal("a command other than GET was requested")
					return 0, nil
				}
			})
			if got != c.empty || got && calls != 2 {
				t.Fatal(got, calls)
			}
		})
	}
}

func TestPowerRechecksBeforePoliteTransition(t *testing.T) {
	const id = "ROOT\\USB\\0001"
	root := controller{id: id, state: "enabled", node: 1, flags: windows.DN_STARTED | windows.DN_DISABLEABLE}
	sleep := controller{id: id, state: "disabled", node: 1, flags: windows.DN_HAS_PROBLEM}
	changed := root
	changed.node++
	foreign := root
	foreign.id = "ROOT\\USB\\0002"
	denied := root
	denied.flags = windows.DN_STARTED
	blocked := controller{state: "blocked"}
	for _, c := range []struct {
		name    string
		wake    bool
		states  []controller
		busyAt  int
		veto    bool
		want    bool
		changes int
	}{
		{"sleep", false, []controller{root, root, blocked, sleep}, 0, false, true, 1},
		{"wake", true, []controller{sleep, sleep, blocked, root}, 0, false, true, 1},
		{"already on", true, []controller{root}, 0, false, false, 0},
		{"already off", false, []controller{sleep}, 0, false, false, 0},
		{"foreign", false, []controller{foreign}, 0, false, false, 0},
		{"new instance", false, []controller{root, changed}, 0, false, false, 0},
		{"new owner", false, []controller{root, foreign}, 0, false, false, 0},
		{"changed before wake", true, []controller{sleep, root}, 0, false, false, 0},
		{"blocked", false, []controller{blocked}, 0, false, false, 0},
		{"non-disableable", false, []controller{denied}, 0, false, false, 0},
		{"already busy", false, []controller{root}, 1, false, false, 0},
		{"attach during check", false, []controller{root, root}, 2, false, false, 0},
		{"veto", false, []controller{root, root}, 0, true, false, 1},
		{"restart needed", false, []controller{root, root, blocked}, 0, false, false, 1},
		{"timeout", true, []controller{sleep}, 0, false, false, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			reads, checks, calls := 0, 0, 0
			got := changePower(id, c.wake, func() controller {
				s := c.states[min(reads, len(c.states)-1)]
				reads++
				return s
			}, func(current controller) bool {
				if current != root || c.wake {
					t.Fatal("unexpected idle check")
				}
				checks++
				return checks != c.busyAt
			}, func(current controller, wake bool) bool {
				if reads < 2 || current.id != id || wake != c.wake || !wake && checks != 2 {
					t.Fatal("unverified power request")
				}
				calls++
				return !c.veto
			}, func(time.Duration) {})
			if got != c.want || calls != c.changes || reads > 23 {
				t.Fatal(got, calls, reads)
			}
		})
	}
}
