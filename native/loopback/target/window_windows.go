package target

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"syscall"
	"unsafe"
)

// The application's main process asks only about windows in its own picker.
// A process id alone is insufficient because both ids and handles get reused.
type Owner struct {
	Window  uint32 `json:"window"`
	Process uint32 `json:"process"`
	Thread  uint32 `json:"thread"`
	Started uint64 `json:"started,string"`
}

var (
	user32      = syscall.NewLazyDLL("user32.dll")
	ownerThread = user32.NewProc("GetWindowThreadProcessId")
	ancestor    = user32.NewProc("GetAncestor")
)

func Identify(window uint32) (Owner, syscall.Handle) {
	var none Owner
	if window == 0 {
		return none, 0
	}
	hwnd := uintptr(window)
	if root, _, _ := ancestor.Call(hwnd, 2); root != hwnd {
		return none, 0
	}
	var pid uint32
	tid, _, _ := ownerThread.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if tid == 0 || pid == 0 || pid == uint32(os.Getpid()) || pid == uint32(os.Getppid()) {
		return none, 0
	}
	const queryAndSynchronize = 0x1000 | 0x100000
	h, err := syscall.OpenProcess(queryAndSynchronize, false, pid)
	if err != nil {
		return none, 0
	}
	var created, exit, kernel, user syscall.Filetime
	if syscall.GetProcessTimes(h, &created, &exit, &kernel, &user) != nil {
		syscall.CloseHandle(h)
		return none, 0
	}
	owner := Owner{window, pid, uint32(tid), uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)}
	if owner.Started == 0 || !owner.Valid(h) {
		syscall.CloseHandle(h)
		return none, 0
	}
	return owner, h
}

func (w Owner) Valid(h syscall.Handle) bool {
	if status, err := syscall.WaitForSingleObject(h, 0); err != nil || status != syscall.WAIT_TIMEOUT {
		return false
	}
	var pid uint32
	tid, _, _ := ownerThread.Call(uintptr(w.Window), uintptr(unsafe.Pointer(&pid)))
	return pid == w.Process && uint32(tid) == w.Thread && tid != 0
}

func Inspect() error {
	var windows []uint32
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 4096)).Decode(&windows); err != nil || len(windows) > 200 {
		return errors.New("invalid selection")
	}
	result := make([]Owner, 0, len(windows))
	for _, window := range windows {
		owner, h := Identify(window)
		if h == 0 {
			continue
		}
		result = append(result, owner)
		syscall.CloseHandle(h)
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func Select(input *bufio.Reader) (Owner, syscall.Handle, error) {
	var w Owner
	line, err := input.ReadSlice('\n')
	if err != nil || len(line) > 256 || json.Unmarshal(line, &w) != nil {
		return Owner{}, 0, errors.New("invalid window")
	}
	current, h := Identify(w.Window)
	if h == 0 || w != current {
		if h != 0 {
			syscall.CloseHandle(h)
		}
		return Owner{}, 0, errors.New("stale window")
	}
	return current, h, nil
}
