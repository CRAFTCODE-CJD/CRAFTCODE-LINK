// A read-only Windows notification subscriber. No sockets, adapter changes,
// route enumeration, external commands, privileges, or user data are needed.
package main

import (
	"errors"
	"io"
	"os"
	"syscall"
	"time"
	"unsafe"
)

func subscribe(hints routeHints) (func(), error) {
	// iphlpapi.dll is a standard system DLL registered by Go's syscall package.
	dll := syscall.NewLazyDLL("iphlpapi.dll")
	notify := dll.NewProc("NotifyRouteChange2")
	cancel := dll.NewProc("CancelMibChangeNotify2")
	if notify.Find() != nil || cancel.Find() != nil {
		return nil, errors.New("route notifications unavailable")
	}
	var handle uintptr
	callback := syscall.NewCallback(hints.routeNotification)
	// AF_UNSPEC: subscribe to both IPv4 and IPv6. InitialNotification=FALSE.
	result, _, _ := notify.Call(0, callback, 0, 0, uintptr(unsafe.Pointer(&handle)))
	if result != 0 || handle == 0 {
		return nil, errors.New("route notification subscription failed")
	}
	return func() {
		// Called only by the owner after leaving the event loop, never inside
		// the callback. That callback performs no waits and holds no resources.
		cancel.Call(handle)
	}, nil
}

func run() error {
	hints := newRouteHints()
	stop, err := subscribe(hints)
	if err != nil {
		return err
	}
	defer stop()
	parentGone := make(chan struct{})
	go func() {
		// Parent EOF is the only control operation. Unexpected input also
		// stops the helper instead of providing a route/command API.
		var byte [1]byte
		os.Stdin.Read(byte[:])
		close(parentGone)
	}()
	if _, err := io.WriteString(os.Stdout, "CCROUTE1\n"); err != nil {
		return err
	}
	// Even during a route storm, emit at most one constant-size hint per
	// second. The parent combines it with its normal interface poll.
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-parentGone:
			return nil
		case <-ticker.C:
			if err := hints.flush(os.Stdout); err != nil {
				return err
			}
		}
	}
}

func main() {
	if len(os.Args) != 1 {
		os.Exit(2)
	}
	if err := run(); err != nil {
		// No raw Windows errors, routes, paths, or addresses on stderr.
		os.Exit(1)
	}
}
