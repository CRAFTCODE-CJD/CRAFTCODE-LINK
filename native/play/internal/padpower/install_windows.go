//go:build amd64

package padpower

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const installDisplay = "CRAFTCODE LINK Playtest Pad"
const installArgument = "--service"

// No elevation request here. The local UI launches this command under UAC
// only after explicit consent. Credentials for a different account are not
// authorization to enroll or remove the requesting account's controller.
func Configure(automatic bool, sid string) bool {
	if !installAllowed(sid, LocalSID(), windows.GetCurrentProcessToken().IsElevated()) {
		return false
	}
	path := InstalledPath()
	if path == "" {
		return false
	}
	self := installCurrent(path)
	if self == nil {
		return false
	}
	defer self.Close()
	release, ok := installParents(filepath.Dir(path))
	if !ok {
		return false
	}
	defer release()
	scm, err := mgr.Connect()
	if err != nil {
		return false
	}
	defer scm.Disconnect()
	if automatic {
		return installEnroll(scm, self, path, sid)
	}
	return installRemove(scm, path, sid)
}

func installAllowed(requested, current string, elevated bool) bool {
	return elevated && requested == current && installUserSID(current)
}

func installConfig(c mgr.Config, path string, start uint32) bool {
	return c.BinaryPathName == syscall.EscapeArg(path)+" "+installArgument &&
		c.ServiceType == windows.SERVICE_WIN32_OWN_PROCESS && c.StartType == start &&
		c.ErrorControl == mgr.ErrorNormal && c.ServiceStartName == "LocalSystem" && c.DisplayName == installDisplay &&
		len(c.Dependencies) == 0 && c.LoadOrderGroup == "" && c.TagId == 0 && c.SidType == windows.SERVICE_SID_TYPE_NONE && !c.DelayedAutoStart
}
func installValidate(s *mgr.Service, path, sid string, start uint32) bool {
	c, err := s.Config()
	return err == nil && installConfig(c, path, start) && installServiceAccess(sid).verify(s.Handle, windows.SE_SERVICE)
}

func installStopped(s *mgr.Service) bool {
	status, err := s.Query()
	return err == nil && status.State == svc.Stopped && status.ProcessId == 0
}

func installStartType(s *mgr.Service, start uint32) bool {
	return windows.ChangeServiceConfig(s.Handle, windows.SERVICE_NO_CHANGE, start, windows.SERVICE_NO_CHANGE, nil, nil, nil, nil, nil, nil, nil) == nil
}

func installEnroll(scm *mgr.Mgr, self *os.File, path, sid string) (ok bool) {
	if !Absent() {
		return false
	}
	if old, err := scm.OpenService(ServiceName); err == nil {
		old.Close()
		return false
	} else if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return false
	}
	id, state := Inspect()
	if !validInstance(id) || state != "enabled" || !Idle(id) {
		return false
	}
	dir := filepath.Dir(path)
	sa := installAttributes()
	if sa == nil || windows.CreateDirectory(windows.StringToUTF16Ptr(dir), sa) != nil {
		return false
	}
	defer func() {
		if !ok {
			windows.RemoveDirectory(windows.StringToUTF16Ptr(dir))
		}
	}()
	dh := installDirectoryHandle(dir)
	if dh == 0 {
		return false
	}
	defer windows.CloseHandle(dh)
	if !installFiles.verify(dh, windows.SE_FILE_OBJECT) {
		return false
	}
	digest := installCopy(self, path, sa)
	if digest == "" {
		return false
	}
	defer func() {
		if !ok {
			windows.DeleteFile(windows.StringToUTF16Ptr(path))
		}
	}()
	file := installOpenImage(path, false)
	if file == nil {
		return false
	}
	defer file.Close()
	if !installFiles.verify(windows.Handle(file.Fd()), windows.SE_FILE_OBJECT) || installHash(file) != digest {
		return false
	}
	// The service cannot start while ACLs and Parameters are incomplete.
	s, err := scm.CreateService(ServiceName, path, mgr.Config{
		StartType: mgr.StartDisabled, ServiceType: windows.SERVICE_WIN32_OWN_PROCESS,
		DisplayName: installDisplay, ErrorControl: mgr.ErrorNormal, ServiceStartName: "LocalSystem",
	}, installArgument)
	if err != nil {
		return false
	}
	defer s.Close()
	defer func() {
		if !ok {
			s.Delete()
		}
	}() // SCM deletes the service key and its Parameters.
	r := installRecord{sid, id, digest, "active"}
	if !installServiceAccess(sid).set(s.Handle, windows.SE_SERVICE) || !installWrite(r) ||
		!installValidate(s, path, sid, mgr.StartDisabled) || !installStopped(s) {
		return false
	}
	owner, instance, hash, power, valid := Registration()
	if !valid || r != (installRecord{owner, instance, hash, power}) {
		return false
	}
	now, state := Inspect()
	return now == id && state == "enabled" && Idle(id) && installStartType(s, mgr.StartManual)
}

func installRemove(scm *mgr.Mgr, path, sid string) bool {
	s, err := scm.OpenService(ServiceName)
	if err != nil {
		return false
	}
	defer s.Close()
	if !installValidate(s, path, sid, mgr.StartManual) || !installStopped(s) {
		return false
	}
	dir := filepath.Dir(path)
	dh := installDirectoryHandle(dir)
	if dh == 0 {
		return false
	}
	defer func() {
		if dh != 0 {
			windows.CloseHandle(dh)
		}
	}()
	if !installFiles.verify(dh, windows.SE_FILE_OBJECT) {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != installFileName {
		return false
	}
	file := installOpenImage(path, true)
	if file == nil {
		return false
	}
	defer file.Close()
	if !installFiles.verify(windows.Handle(file.Fd()), windows.SE_FILE_OBJECT) {
		return false
	}
	r, ok := installOwned(sid, installHash(file))
	if !ok {
		return false
	}

	// Restrict even previously opened SERVICE_START handles. Never stop or
	// forcibly unload a busy service. Query again after barring new starts.
	removed := installDisarm(r, installRemoval{
		bar:     func() bool { return installStartType(s, mgr.StartDisabled) },
		restore: func() { installStartType(s, mgr.StartManual) },
		verify: func() bool {
			again, valid := installOwned(sid, r.digest)
			return valid && again == r && installValidate(s, path, sid, mgr.StartDisabled) && installStopped(s)
		},
		inspect: Inspect, enable: func(id string) bool { return SetEnabled(id, true) },
		mark:   func(drop bool) bool { return installMark(file, drop) },
		remove: func() bool { return s.Delete() == nil },
		power:  SetPower,
	})
	if !removed {
		return false
	}
	err = file.Close()
	windows.CloseHandle(dh)
	dh = 0
	return err == nil && windows.RemoveDirectory(windows.StringToUTF16Ptr(dir)) == nil
}

func installOwned(sid, digest string) (installRecord, bool) {
	owner, id, hash, power, ok := Registration()
	r := installRecord{owner, id, hash, power}
	return r, ok && owner == sid && hash == digest && r.valid()
}

type installRemoval struct {
	bar     func() bool
	restore func()
	verify  func() bool
	inspect func() (string, string)
	enable  func(string) bool
	power   func(string) bool
	mark    func(bool) bool
	remove  func() bool
}

func installDisarm(r installRecord, op installRemoval) (removed bool) {
	if !r.valid() || r.power == "waking" || r.power == "stopping" || !op.bar() {
		return false
	}
	defer func() {
		if !removed {
			op.restore()
		}
	}()
	if !op.verify() {
		return false
	}
	id, state := op.inspect()
	if id != r.instance {
		return false
	}
	switch state {
	case "enabled": // Shared or in use. Do not send any USB/IP or PnP commands.
	case "disabled":
		if r.power != "sleeping" || !op.enable(id) {
			return false
		}
		// If removal is interrupted leave hardware enabled, with automatic
		// changes suspended until the local owner reviews the configuration.
		if !op.power("busy") {
			return false
		}
		if current, now := op.inspect(); current != id || now != "enabled" {
			return false
		}
	default:
		return false
	}
	if !op.mark(true) {
		return false
	}
	if !op.remove() {
		op.mark(false)
		return false
	}
	return true
}
