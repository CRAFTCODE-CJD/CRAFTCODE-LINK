package main

import (
	"encoding/binary"
	"syscall"
	"unsafe"
)

// Inspect only the mandatory integrity label, never user names, memberships
// or privileges. No token duplication, modification or process enumeration.
func integrityLevel(process syscall.Handle) (uint32, bool) {
	var token syscall.Token
	if syscall.OpenProcessToken(process, syscall.TOKEN_QUERY, &token) != nil {
		return 0, false
	}
	defer token.Close()
	// TOKEN_MANDATORY_LABEL and space for SECURITY_MAX_SID_SIZE.
	var info struct {
		label syscall.SIDAndAttributes
		data  [68]byte
	}
	var size uint32
	base := unsafe.Pointer(&info)
	if syscall.GetTokenInformation(token, syscall.TokenIntegrityLevel, (*byte)(base), uint32(unsafe.Sizeof(info)), &size) != nil ||
		uintptr(size) > unsafe.Sizeof(info) || info.label.Sid == nil {
		return 0, false
	}
	// Keep the kernel-provided pointer inside this reply. A mandatory label
	// is S-1-16-RID, with exactly one little-endian subauthority.
	offset := uintptr(unsafe.Pointer(info.label.Sid)) - uintptr(base)
	if offset < unsafe.Sizeof(info.label) || offset > uintptr(size) || uintptr(size)-offset < 12 {
		return 0, false
	}
	sid := unsafe.Slice((*byte)(base), size)[offset:]
	if binary.BigEndian.Uint64(sid[:8]) != 0x0101000000000010 {
		return 0, false
	}
	return binary.LittleEndian.Uint32(sid[8:12]), true
}

func inputAccess(target syscall.Handle, read func(syscall.Handle) (uint32, bool)) string {
	self, err := syscall.GetCurrentProcess()
	if err != nil {
		return "unsupported"
	}
	from, fromOK := read(self)
	to, toOK := read(target)
	if !fromOK || !toOK {
		return "unsupported"
	}
	if to > from {
		return "privilege"
	}
	return ""
}
