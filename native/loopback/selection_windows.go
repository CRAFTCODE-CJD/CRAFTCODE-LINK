package main

import (
	"bufio"
	"craftcode.link/loopback/target"
	"io"
	"os"
	"syscall"
	"time"
)

func inspectWindows() error { return target.Inspect() }

func captureWindow() error {
	input := bufio.NewReaderSize(os.Stdin, 512)
	owner, h, err := target.Select(input)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	go func() { io.Copy(io.Discard, input); os.Exit(0) }()
	// Keep the process handle open throughout activation and capture. End even
	// when the audio engine is silent or the parent has stopped reading PCM.
	done := make(chan struct{})
	defer close(done)
	go func() {
		ticker := time.NewTicker(60 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if !owner.Valid(h) {
					os.Exit(1)
				}
			}
		}
	}()
	return capture(owner.Process)
}
