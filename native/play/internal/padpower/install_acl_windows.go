//go:build amd64

package padpower

import (
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// Only the SCM and the elevated setup program may change the executable,
// the service configuration or the machine-wide parameters. The owner of
// the LINK profile is granted exactly Start and QueryStatus on this service.
const (
	installSystem           = "S-1-5-18"
	installAdmins           = "S-1-5-32-544"
	installUsers            = "S-1-5-32-545"
	installTrustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
	installInfo             = windows.OWNER_SECURITY_INFORMATION | windows.DACL_SECURITY_INFORMATION
)

type installAccess struct {
	full, read uint32
	reader     string
}

var (
	installFiles = installAccess{0x1f01ff, windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE, installUsers}
	installKey   = installAccess{registry.ALL_ACCESS, registry.READ, installUsers}
)

func installServiceAccess(sid string) installAccess {
	return installAccess{windows.SERVICE_ALL_ACCESS, windows.SERVICE_START | windows.SERVICE_QUERY_STATUS, sid}
}

func (a installAccess) descriptor() (*windows.SECURITY_DESCRIPTOR, error) {
	return windows.SecurityDescriptorFromString(fmt.Sprintf("O:BAD:P(A;;0x%x;;;SY)(A;;0x%x;;;BA)(A;;0x%x;;;%s)", a.full, a.full, a.read, a.reader))
}

func (a installAccess) set(h windows.Handle, kind windows.SE_OBJECT_TYPE) bool {
	sd, err := a.descriptor()
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return false
	}
	info := windows.SECURITY_INFORMATION(installInfo)
	if kind != windows.SE_SERVICE {
		info |= windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return windows.SetSecurityInfo(h, kind, info, owner, nil, acl, nil) == nil && a.verify(h, kind)
}

func (a installAccess) verify(h windows.Handle, kind windows.SE_OBJECT_TYPE) bool {
	sd, err := windows.GetSecurityInfo(h, kind, installInfo)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || owner.String() != installAdmins {
		return false
	}
	flags, _, err := sd.Control()
	if err != nil || kind != windows.SE_SERVICE && flags&windows.SE_DACL_PROTECTED == 0 {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 3 {
		return false
	}
	expected := map[string]uint32{installSystem: a.full, installAdmins: a.full, a.reader: a.read}
	defer runtime.KeepAlive(sd)
	for i := uint32(0); i < 3; i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags != 0 {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		if mask, ok := expected[sid]; !ok || mask != uint32(ace.Mask) {
			return false
		}
		delete(expected, sid)
	}
	return len(expected) == 0
}

func installTrustedOwner(s string) bool {
	return s == installAdmins || s == installSystem || s == installTrustedInstaller
}

// Parent security matters even with a protected child ACL. For example,
// FILE_DELETE_CHILD on Program Files would allow replacing the whole folder.
func installParent(h windows.Handle, kind windows.SE_OBJECT_TYPE, forbidden uint32) bool {
	sd, err := windows.GetSecurityInfo(h, kind, installInfo)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !installTrustedOwner(owner.String()) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return false
	}
	defer runtime.KeepAlive(sd)
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil {
			return false
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		if uint32(ace.Mask)&(forbidden|windows.WRITE_DAC|windows.WRITE_OWNER|windows.GENERIC_ALL|windows.GENERIC_WRITE) != 0 &&
			!installTrustedOwner((*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()) {
			return false
		}
	}
	return true
}
