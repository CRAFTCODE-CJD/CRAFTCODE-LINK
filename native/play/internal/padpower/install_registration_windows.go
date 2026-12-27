//go:build amd64

package padpower

import (
	"encoding/hex"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const ServiceName = "CraftcodeLinkPlaytestPad"
const installHKLM = `SYSTEM\CurrentControlSet\Services\` + ServiceName

type installRecord struct{ owner, instance, digest, power string }

var (
	installSIDRE = regexp.MustCompile(`^S-1-(5-21|12-1)(-[1-9][0-9]{0,9}){4}$`)
)

func installUserSID(sid string) bool {
	if !installSIDRE.MatchString(sid) {
		return false
	}
	for _, piece := range strings.Split(sid, "-")[4:] {
		if _, err := strconv.ParseUint(piece, 10, 32); err != nil {
			return false
		}
	}
	return true
}
func installPower(s string) bool {
	switch s {
	case "active", "sleeping", "busy", "waking", "stopping":
		return true
	}
	return Leased(s)
}
func (r installRecord) valid() bool {
	if !installUserSID(r.owner) || !validInstance(r.instance) || !installPower(r.power) || len(r.digest) != 64 || r.digest != strings.ToLower(r.digest) {
		return false
	}
	_, err := hex.DecodeString(r.digest)
	return err == nil
}

// Reading an ordinary REG_SZ with an embedded NUL must not silently turn it
// into an allowed command/state. All four fields are bounded ASCII strings.
type installValues interface {
	GetValue(string, []byte) (int, uint32, error)
}

func installValue(k installValues, name string) string {
	var buf [400]byte
	n, typ, err := k.GetValue(name, buf[:])
	if err != nil || typ != registry.SZ || n < 4 || n > len(buf) || n%2 != 0 || buf[n-1] != 0 || buf[n-2] != 0 {
		return ""
	}
	for i := 0; i < n-2; i += 2 {
		if buf[i] < 33 || buf[i] > 126 || buf[i+1] != 0 {
			return ""
		}
		buf[i/2] = buf[i]
	}
	return string(buf[:n/2-1])
}

func installRead(k installValues) (installRecord, bool) {
	r := installRecord{installValue(k, "Owner"), installValue(k, "Instance"), installValue(k, "Digest"), installValue(k, "Power")}
	if !r.valid() {
		return installRecord{}, false
	}
	return r, true
}

// Open links themselves. Neither the service key nor its parameters may
// redirect our reads or writes to other existing configuration.
func installRegOpen(base registry.Key, path string, access uint32) (registry.Key, error) {
	const openLink = 8 // REG_OPTION_OPEN_LINK
	s, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	var handle windows.Handle
	err = windows.RegOpenKeyEx(windows.Handle(base), s, openLink, access|registry.WOW64_64KEY, &handle)
	if err != nil {
		return 0, err
	}
	k := registry.Key(handle)
	if _, _, err = k.GetValue("SymbolicLinkValue", nil); err != registry.ErrNotExist {
		k.Close()
		return 0, windows.ERROR_INVALID_DATA
	}
	return k, nil
}
func installRoot(write bool) (registry.Key, bool) {
	access := uint32(registry.READ)
	if write {
		access |= registry.CREATE_SUB_KEY
	}
	k, err := installRegOpen(registry.LOCAL_MACHINE, installHKLM, access)
	if err != nil {
		return 0, false
	}
	if !installParent(windows.Handle(k), windows.SE_REGISTRY_KEY, windows.DELETE|registry.CREATE_SUB_KEY|registry.SET_VALUE|windows.KEY_CREATE_LINK) {
		k.Close()
		return 0, false
	}
	return k, true
}
func installParameters(write bool) (registry.Key, installRecord, bool) {
	root, ok := installRoot(false)
	if !ok {
		return 0, installRecord{}, false
	}
	defer root.Close()
	access := uint32(registry.READ)
	if write {
		access |= registry.SET_VALUE
	}
	k, err := installRegOpen(root, "Parameters", access)
	if err != nil {
		return 0, installRecord{}, false
	}
	if stat, err := k.Stat(); err == nil && stat.SubKeyCount == 0 && stat.ValueCount == 4 && installKey.verify(windows.Handle(k), windows.SE_REGISTRY_KEY) {
		if r, ok := installRead(k); ok {
			return k, r, true
		}
	}
	k.Close()
	return 0, installRecord{}, false
}

// Registration requires only read access. Never consult a per-user or
// portable profile for machine-wide policy. The caller verifies its image.
func Registration() (owner, instance, digest, power string, ok bool) {
	k, r, ok := installParameters(false)
	if !ok {
		return "", "", "", "", false
	}
	k.Close()
	return r.owner, r.instance, r.digest, r.power, true
}

func SetPower(state string) bool {
	if !installPower(state) {
		return false
	}
	k, _, ok := installParameters(true)
	if !ok {
		return false
	}
	defer k.Close()
	return k.SetStringValue("Power", state) == nil && installValue(k, "Power") == state
}

func installWrite(r installRecord) bool {
	if !r.valid() {
		return false
	}
	root, ok := installRoot(true)
	if !ok {
		return false
	}
	defer root.Close()
	k, existing, err := registry.CreateKey(root, "Parameters", registry.ALL_ACCESS|registry.WOW64_64KEY)
	if err != nil {
		return false
	}
	defer k.Close()
	if existing || !installKey.set(windows.Handle(k), windows.SE_REGISTRY_KEY) {
		return false
	}
	for name, value := range map[string]string{"Owner": r.owner, "Instance": r.instance, "Digest": r.digest, "Power": r.power} {
		if k.SetStringValue(name, value) != nil {
			return false
		}
	}
	got, ok := installRead(k)
	return ok && got == r
}
