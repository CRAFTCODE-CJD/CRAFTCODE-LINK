//go:build amd64

package padpower

// No real service, registry, filesystem, elevation or device calls.
import (
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc/mgr"
)

const installFakeSID = "S-1-5-21-10-11-12-1010"
const installFakeID = `ROOT\USB\0007`

type installFakeValues map[string]string

func (k installFakeValues) GetValue(name string, dst []byte) (int, uint32, error) {
	value, ok := k[name]
	if !ok {
		return 0, 0, registry.ErrNotExist
	}
	n := 2*len(value) + 2
	if n > len(dst) {
		return n, registry.SZ, registry.ErrShortBuffer
	}
	for i := 0; i < len(value); i++ {
		dst[2*i] = value[i]
	}
	return n, registry.SZ, nil
}

func TestInstallRegistrationValidation(t *testing.T) {
	base := installFakeValues{"Owner": installFakeSID, "Instance": installFakeID, "Digest": strings.Repeat("a", 64), "Power": "active"}
	if r, ok := installRead(base); !ok || r.owner != installFakeSID || r.instance != installFakeID || r.digest != base["Digest"] || r.power != "active" {
		t.Fatal("valid record")
	}
	for k, values := range map[string][]string{
		"Owner":    {"", installSystem, installAdmins, installUsers, "S-1-5-21-1-2-3-4294967296", installFakeSID + ";(A;;FA;;;WD)"},
		"Digest":   {"", strings.Repeat("A", 64), strings.Repeat("z", 64), strings.Repeat("0", 63), strings.Repeat("x", 500)},
		"Instance": {`ROOT\USB\*`, `ROOT\USB\4`, `USB\ROOT_HUB30\0007`, ""},
		"Power":    {"", "ACTIVE", "active\x00extra", "sleep", "busy ", "command"},
	} {
		old := base[k]
		for _, v := range values {
			base[k] = v
			if r, ok := installRead(base); ok || r != (installRecord{}) {
				t.Fatal("unexpected record", k)
			}
		}
		base[k] = old
	}
	for _, s := range []string{"active", "sleeping", "busy", "waking", "stopping"} {
		base["Power"] = s
		if _, ok := installRead(base); !ok {
			t.Fatal(s)
		}
	}
}

func TestInstallLocalAuthorityAndCommand(t *testing.T) {
	if !installAllowed(installFakeSID, installFakeSID, true) || installAllowed(installFakeSID, installFakeSID, false) ||
		installAllowed(installFakeSID, installFakeSID+"1", true) || installAllowed(installSystem, installSystem, true) {
		t.Fatal("local authority")
	}
	if a := installServiceAccess(installFakeSID); a.reader != installFakeSID || a.read != windows.SERVICE_START|windows.SERVICE_QUERY_STATUS || a.full != windows.SERVICE_ALL_ACCESS {
		t.Fatal("service access")
	}
	if installFiles.read != windows.FILE_GENERIC_EXECUTE|windows.FILE_GENERIC_READ || installKey.read != registry.READ {
		t.Fatal("user permissions")
	}
	const path = `C:\Program Files\CRAFTCODE LINK Playtest Pad\link-pad-care.exe`
	c := mgr.Config{BinaryPathName: `"` + path + `" --service`, DisplayName: installDisplay, ServiceStartName: "LocalSystem", StartType: mgr.StartManual, ServiceType: windows.SERVICE_WIN32_OWN_PROCESS, ErrorControl: mgr.ErrorNormal}
	if !installConfig(c, path, mgr.StartManual) {
		t.Fatal("valid service")
	}
	for _, change := range []func(*mgr.Config){
		func(c *mgr.Config) { c.StartType = mgr.StartAutomatic }, func(c *mgr.Config) { c.ServiceType = windows.SERVICE_KERNEL_DRIVER },
		func(c *mgr.Config) { c.BinaryPathName += " --extra" }, func(c *mgr.Config) { c.BinaryPathName = path + " --service" },
		func(c *mgr.Config) { c.ServiceStartName = "other" }, func(c *mgr.Config) { c.Dependencies = []string{"other"} },
	} {
		diff := c
		change(&diff)
		if installConfig(diff, path, mgr.StartManual) {
			t.Fatal("wrong service accepted")
		}
	}
}

func TestInstallRemovalGuard(t *testing.T) {
	for _, tc := range []struct {
		name, power, state, fail string
		want                     bool
		steps                    string
	}{
		{"ownership changed", "active", "changed", "", false, "bar verify inspect restore"},
		{"controllers shared", "busy", "enabled", "", true, "bar verify inspect mark remove"},
		{"already on", "active", "enabled", "", true, "bar verify inspect mark remove"},
		{"waking", "waking", "enabled", "", false, ""},
		{"stopping", "stopping", "disabled", "", false, ""},
		{"operator disabled", "active", "disabled", "", false, "bar verify inspect restore"},
		{"missing", "sleeping", "missing", "", false, "bar verify inspect restore"},
		{"unknown", "busy", "blocked", "", false, "bar verify inspect restore"},
		{"start race", "sleeping", "disabled", "verify", false, "bar verify restore"},
		{"bar failed", "busy", "enabled", "bar", false, "bar"},
		{"wake failed", "sleeping", "disabled", "enable", false, "bar verify inspect enable restore"},
		{"recheck failed", "sleeping", "disabled", "wake", false, "bar verify inspect enable busy inspect restore"},
		{"wake", "sleeping", "disabled", "", true, "bar verify inspect enable busy inspect mark remove"},
		{"cannot mark", "active", "enabled", "mark", false, "bar verify inspect mark restore"},
		{"rollback", "active", "enabled", "remove", false, "bar verify inspect mark remove unmark restore"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := installRecord{installFakeSID, installFakeID, strings.Repeat("1", 64), tc.power}
			var events []string
			add := func(e string) bool { events = append(events, e); return tc.fail != e }
			status := tc.state
			op := installRemoval{
				bar:     func() bool { return add("bar") },
				restore: func() { add("restore") },
				verify:  func() bool { return add("verify") },
				inspect: func() (string, string) {
					add("inspect")
					if status == "changed" {
						return `ROOT\USB\0008`, "enabled"
					}
					return r.instance, status
				},
				enable: func(id string) bool {
					if id != r.instance {
						t.Fatal("wrong controller")
					}
					if tc.fail != "wake" {
						status = "enabled"
					}
					return add("enable")
				},
				power: add,
				mark: func(drop bool) bool {
					if drop {
						return add("mark")
					}
					return add("unmark")
				},
				remove: func() bool { return add("remove") },
			}
			if got := installDisarm(r, op); got != tc.want || !slices.Equal(events, strings.Fields(tc.steps)) {
				t.Fatal(got, events)
			}
		})
	}
}
