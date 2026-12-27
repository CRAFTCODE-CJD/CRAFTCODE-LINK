package main

// Local launcher for the Windows Remote Assistance start page. This is
// independent of window input and the Play protocol. No host name, address,
// invitation, file, switch or credentials ever pass to the Windows program.
import (
	"encoding/hex"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func assistanceCommand(args []string) string {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return "unavailable"
	}
	root, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return "unavailable"
	}
	return assistanceLocal(args, dir, root, assistanceUser, assistancePin, assistanceStart)
}

func assistanceLocal(args []string, dir, root string, allowed func() bool, pin func(string) func(), start func(string) error) string {
	if len(args) != 1 || args[0] != "--assistance-check" && args[0] != "--assistance-open" || !allowed() ||
		len(root) < 4 || len(filepath.VolumeName(root)) != 2 || !filepath.IsAbs(root) || filepath.Clean(root) != root ||
		strings.ContainsAny(root[2:], ":\x00\"") || !strings.EqualFold(dir, filepath.Join(root, "System32")) {
		return "unavailable"
	}
	path := filepath.Join(dir, "msra.exe")
	closeImage := pin(path)
	if closeImage == nil {
		return "unavailable"
	}
	defer closeImage()
	if args[0] == "--assistance-check" {
		return "available"
	}
	switch start(path) {
	case nil:
		return "opened"
	case windows.ERROR_ELEVATION_REQUIRED:
		return "manual"
	default:
		return "unavailable"
	}
}

func assistanceUser() bool {
	self, e := syscall.GetCurrentProcess()
	level, ok := integrityLevel(self)
	if e != nil || !ok || level != 0x2000 {
		return false
	}
	var value, n uint32
	for _, kind := range []uint32{windows.TokenElevation, windows.TokenUIAccess} {
		if windows.GetTokenInformation(windows.GetCurrentProcessToken(), kind, (*byte)(unsafe.Pointer(&value)), 4, &n) != nil || n != 4 || value != 0 {
			return false
		}
	}
	return true
}

func assistanceStart(path string) error {
	// Absolute application name, no command line, no inherited handles.
	// Do not retry with ShellExecute: a UIAccess manifest can cause 740.
	var p windows.ProcessInformation
	s := windows.StartupInfo{Cb: uint32(unsafe.Sizeof(windows.StartupInfo{}))}
	err := windows.CreateProcess(windows.StringToUTF16Ptr(path), nil, nil, nil, false, 0, nil, windows.StringToUTF16Ptr(filepath.Dir(path)), &s, &p)
	if err != nil {
		return err
	}
	windows.CloseHandle(p.Thread)
	windows.CloseHandle(p.Process)
	return nil
}

func assistancePin(path string) func() {
	if windows.GetDriveType(windows.StringToUTF16Ptr(path[:3])) != windows.DRIVE_FIXED {
		return nil
	}

	dir := filepath.Dir(path)
	for _, folder := range []string{filepath.Dir(dir), dir} {
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(folder))
		if err != nil || attrs&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != windows.FILE_ATTRIBUTE_DIRECTORY {
			return nil
		}
	}
	name := windows.StringToUTF16Ptr(path)
	h, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil
	}
	// System files can also have a WinSxS hard link. Verify the canonical
	// path, real owner and signature while denying writes and replacement.
	release := func() { windows.CloseHandle(h) }
	if !assistanceImage(h, path) || !assistanceTrust(h, name, path) {
		release()
		return nil
	}
	return release
}

func assistanceImage(h windows.Handle, path string) bool {
	var info windows.ByHandleFileInformation
	var final [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &final[0], uint32(len(final)), 0)
	if err != nil || n >= uint32(len(final)) || !strings.EqualFold(windows.UTF16ToString(final[:n]), "\\\\?\\"+path) ||
		windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		info.FileSizeHigh != 0 || info.FileSizeLow == 0 || info.FileSizeLow > 64<<20 {
		return false
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	const trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
	return err == nil && owner != nil && owner.String() == trustedInstaller
}

// No UI, certificate downloads, online revocation or persisted trust state.
// Always close provider state, including when a signature was rejected.
func assistanceVerify(kind uint32, subject unsafe.Pointer) bool {
	data := windows.WinTrustData{
		Size:     uint32(unsafe.Sizeof(windows.WinTrustData{})),
		UIChoice: windows.WTD_UI_NONE, RevocationChecks: windows.WTD_REVOKE_NONE,
		ProvFlags:   windows.WTD_CACHE_ONLY_URL_RETRIEVAL | windows.WTD_REVOCATION_CHECK_NONE | windows.WTD_DISABLE_MD2_MD4,
		UnionChoice: kind, FileOrCatalogOrBlobOrSgnrOrCert: subject,
		StateAction: windows.WTD_STATEACTION_VERIFY,
	}
	verify := func() error {
		return windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, &data)
	}
	err := verify()
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	return verify() == nil && err == nil
}

// Windows 10 ships MSRA as a catalog-signed component without an embedded
// certificate. Check the SHA-256 catalog entry for the same open image.
type assistanceCatalog struct {
	size, version      uint32
	file, member, name *uint16
	image              windows.Handle
	hash               *byte
	hashSize           uint32
	context            uintptr
	admin              windows.Handle
}

func assistanceTrust(h windows.Handle, name *uint16, path string) bool {
	info := windows.WinTrustFileInfo{Size: uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})), FilePath: name, File: h}
	if assistanceVerify(windows.WTD_CHOICE_FILE, unsafe.Pointer(&info)) {
		return true
	}
	dll := windows.NewLazySystemDLL("wintrust.dll")
	acquire := dll.NewProc("CryptCATAdminAcquireContext2")
	release := dll.NewProc("CryptCATAdminReleaseContext")
	calculate := dll.NewProc("CryptCATAdminCalcHashFromFileHandle2")
	find := dll.NewProc("CryptCATAdminEnumCatalogFromHash")
	describe := dll.NewProc("CryptCATCatalogInfoFromContext")
	free := dll.NewProc("CryptCATAdminReleaseCatalogContext")
	for _, p := range []*windows.LazyProc{acquire, release, calculate, find, describe, free} {
		if p.Find() != nil {
			return false
		}
	}
	var admin windows.Handle
	algorithm := windows.StringToUTF16Ptr("SHA256")
	if result, _, _ := acquire.Call(uintptr(unsafe.Pointer(&admin)), 0, uintptr(unsafe.Pointer(algorithm)), 0, 0); result == 0 || admin == 0 {
		return false
	}
	defer release.Call(uintptr(admin), 0)
	var hash [32]byte
	size := uint32(len(hash))
	if result, _, _ := calculate.Call(uintptr(admin), uintptr(h), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&hash[0])), 0); result == 0 || size != 32 {
		return false
	}
	cat, _, _ := find.Call(uintptr(admin), uintptr(unsafe.Pointer(&hash[0])), uintptr(size), 0, 0)
	if cat == 0 {
		return false
	}
	defer free.Call(uintptr(admin), cat, 0)
	var file struct {
		size uint32
		name [windows.MAX_PATH]uint16
	}
	file.size = uint32(unsafe.Sizeof(file))
	if result, _, _ := describe.Call(cat, uintptr(unsafe.Pointer(&file)), 0); result == 0 {
		return false
	}
	catalogPath := windows.UTF16ToString(file.name[:])
	if filepath.Clean(catalogPath) != catalogPath || !strings.EqualFold(filepath.Ext(catalogPath), ".cat") ||
		!strings.EqualFold(filepath.Dir(filepath.Dir(catalogPath)), filepath.Join(filepath.Dir(path), "CatRoot")) {
		return false
	}
	c := assistanceCatalog{
		size: uint32(unsafe.Sizeof(assistanceCatalog{})), file: &file.name[0], name: name, image: h,
		member: windows.StringToUTF16Ptr(strings.ToUpper(hex.EncodeToString(hash[:]))),
		hash:   &hash[0], hashSize: size, admin: admin,
	}
	return assistanceVerify(windows.WTD_CHOICE_CATALOG, unsafe.Pointer(&c))
}
