//go:build amd64

package padpower

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const installFileName = "link-pad-care.exe"
const installFolder = "CRAFTCODE LINK Playtest Pad"
const installMaxBytes = 32 << 20

func installLocalPath(p string) bool {
	return len(p) > 3 && len(filepath.VolumeName(p)) == 2 && filepath.IsAbs(p) && filepath.Clean(p) == p &&
		!strings.ContainsAny(p[2:], ":\"\x00") && windows.GetDriveType(windows.StringToUTF16Ptr(p[:3])) == windows.DRIVE_FIXED
}

// InstalledPath never uses %ProgramFiles% or a path from a client.
func InstalledPath() string {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil || !installLocalPath(dir) {
		return ""
	}
	return filepath.Join(dir, installFolder, installFileName)
}

// Check the final normalized DOS path while the same non-delete-shared
// handle is held. Reject junctions, hard links and redirected ancestors.
func installIdentity(h windows.Handle, path string, directory bool) bool {
	var name [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &name[0], uint32(len(name)), 0)
	if err != nil || n == 0 || n >= uint32(len(name)) || !strings.EqualFold(windows.UTF16ToString(name[:n]), `\\?\`+path) {
		return false
	}
	var info windows.ByHandleFileInformation
	return windows.GetFileInformationByHandle(h, &info) == nil && info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 &&
		(info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) == directory &&
		(directory || info.NumberOfLinks == 1 && info.FileSizeHigh == 0 && info.FileSizeLow < installMaxBytes)
}

func installDirectoryHandle(dir string) windows.Handle {
	h, err := windows.CreateFile(windows.StringToUTF16Ptr(dir), windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return 0
	}
	if !installIdentity(h, dir, true) {
		windows.CloseHandle(h)
		return 0
	}
	return h
}

func installParents(folder string) (func(), bool) {
	var handles []windows.Handle
	closeAll := func() {
		for _, h := range handles {
			windows.CloseHandle(h)
		}
	}
	for p := filepath.Dir(folder); ; p = filepath.Dir(p) {
		h := installDirectoryHandle(p)
		if h == 0 {
			closeAll()
			return nil, false
		}
		handles = append(handles, h)
		const deleteChild = 0x40
		deny := uint32(windows.DELETE | deleteChild | windows.FILE_WRITE_ATTRIBUTES)
		if p == filepath.Dir(folder) {
			deny |= windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA
		}
		if !installParent(h, windows.SE_FILE_OBJECT, deny) {
			closeAll()
			return nil, false
		}
		if filepath.Dir(p) == p {
			break
		}
	}
	return closeAll, true
}

func installOpenImage(path string, removing bool) *os.File {
	access := uint32(windows.GENERIC_READ)
	if removing {
		access |= windows.DELETE
	}
	h, err := windows.CreateFile(windows.StringToUTF16Ptr(path), access, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil
	}
	if !installIdentity(h, path, false) {
		windows.CloseHandle(h)
		return nil
	}
	return os.NewFile(uintptr(h), path)
}

func installHash(file *os.File) string {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return ""
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, installMaxBytes))
	if err != nil || n == 0 || n >= installMaxBytes {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func installAttributes() *windows.SecurityAttributes {
	sd, err := installFiles.descriptor()
	if err != nil {
		return nil
	}
	return &windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
}

func installMark(file *os.File, remove bool) bool {
	var disposition uint32
	if remove {
		disposition = 1
	}
	return windows.SetFileInformationByHandle(windows.Handle(file.Fd()), windows.FileDispositionInfo, (*byte)(unsafe.Pointer(&disposition)), 4) == nil
}

func installCurrent(target string) *os.File {
	self, err := os.Executable()
	if err != nil || !installLocalPath(self) || strings.EqualFold(self, target) || !strings.EqualFold(filepath.Base(self), installFileName) {
		return nil
	}
	var name [32768]uint16
	n := uint32(len(name))
	if windows.QueryFullProcessImageName(windows.CurrentProcess(), 0, &name[0], &n) != nil || n == 0 || n >= uint32(len(name)) ||
		!strings.EqualFold(windows.UTF16ToString(name[:n]), self) {
		return nil
	}
	return installOpenImage(self, false)
}

// CREATE_NEW under the freshly created private directory. No path, URL,
// content, command or digest can be supplied by a client.
func installCopy(src *os.File, path string, sa *windows.SecurityAttributes) (digest string) {
	h, err := windows.CreateFile(windows.StringToUTF16Ptr(path), windows.GENERIC_WRITE|windows.GENERIC_READ|windows.DELETE, 0, sa, windows.CREATE_NEW, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return ""
	}
	dst := os.NewFile(uintptr(h), path)
	defer func() {
		if digest == "" {
			installMark(dst, true)
		}
		if dst.Close() != nil {
			digest = ""
		}
	}()
	if !installIdentity(h, path, false) || !installFiles.verify(h, windows.SE_FILE_OBJECT) {
		return ""
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, hash), io.LimitReader(src, installMaxBytes))
	if err != nil || n == 0 || n >= installMaxBytes || dst.Sync() != nil {
		return ""
	}
	got := hex.EncodeToString(hash.Sum(nil))
	if installHash(dst) != got {
		return ""
	}
	return got
}
