package main

import (
	"bufio"
	"context"
	"craftcode.link/loopback/target"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// Starts only under the explicit two-tone test below. No desktop or mic is
// recorded. Both PCM streams remain in memory and only tone levels are printed.
func TestWindowToneFixture(t *testing.T) {
	if os.Getenv("LINK_QA_WINDOW_AUDIO") != "child" {
		return
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user32 := syscall.NewLazyDLL("user32.dll")
	cls, _ := syscall.UTF16PtrFromString("STATIC")
	w, _, err := user32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(cls)), 0, 0x80000000, 0, 0, 4, 4, 0, 0, 0, 0)
	if w == 0 {
		t.Fatal(err)
	}
	defer user32.NewProc("DestroyWindow").Call(w)
	stop, err := playTone(gameHz)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	fmt.Println(w)
	io.Copy(io.Discard, os.Stdin)
}

func TestApplicationAudioIsolation(t *testing.T) {
	if os.Getenv("LINK_QA_WINDOW_AUDIO") != "1" {
		t.Skip("opt in to two brief local test tones with LINK_QA_WINDOW_AUDIO=1")
	}
	helper, err := filepath.Abs("../../bin/link-audio.exe")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	start := func(exe string, mode string) (*exec.Cmd, io.WriteCloser, *bufio.Reader) {
		cmd := exec.CommandContext(ctx, exe, mode)
		cmd.Env = append(os.Environ(), "LINK_QA_WINDOW_AUDIO=child")
		input, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		output, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { input.Close(); cmd.Process.Kill(); cmd.Wait() })
		return cmd, input, bufio.NewReader(output)
	}
	exe, _ := os.Executable()
	_, gameIn, gameOut := start(exe, "-test.run=^TestWindowToneFixture$")
	var w uint32
	if _, err := fmt.Fscan(gameOut, &w); err != nil || w == 0 {
		t.Fatal("test window failed", err)
	}
	_, _, tone := start(helper, "--check-tone")
	if err := ready(tone, "READY"); err != nil {
		t.Fatal(err)
	}
	probe := exec.CommandContext(ctx, helper, "--inspect-windows")
	probe.Stdin = strings.NewReader(fmt.Sprintf("[%d]", w))
	bytes, err := probe.Output()
	var owners []target.Owner
	if err != nil || json.Unmarshal(bytes, &owners) != nil || len(owners) != 1 {
		t.Fatal("could not bind window", err)
	}
	stale := owners[0]
	stale.Started++
	_, in, bad := start(helper, "--window-audio")
	if err = json.NewEncoder(in).Encode(stale); err != nil {
		t.Fatal(err)
	}
	if _, err = bad.ReadByte(); err != io.EOF || ctx.Err() != nil {
		t.Fatal("stale selection was not rejected")
	}
	_, _, observer := start(helper, "--check-observer")
	scoped, request, out := start(helper, "--window-audio")
	if err = json.NewEncoder(request).Encode(owners[0]); err != nil {
		t.Fatal(err)
	}
	if err = ready(out, "CCPCM02"); err != nil {
		t.Fatal("scoped capture unavailable", err)
	}
	pcm := make([]byte, 2*sampleRate*4)
	if _, err = io.ReadFull(out, pcm); err != nil {
		t.Fatal(err)
	}
	var refGame, refOther float64
	if _, err = fmt.Fscan(observer, &refGame, &refOther); err != nil {
		t.Fatal(err)
	}
	game, other := level(pcm, gameHz), level(pcm, callHz)
	t.Logf("Reference %.1f / %.1f dB; selected %.1f / %.1f dB", refGame, refOther, game, other)
	if refGame < -55 || refOther < -55 {
		t.Fatal("reference too quiet")
	}
	if game < refGame-10 || other > refOther-30 || other > game-30 {
		t.Fatal("insufficient separation")
	}
	gameIn.Close()
	quit := make(chan error, 1)
	go func() { quit <- scoped.Wait() }()
	select {
	case <-quit:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("capture outlived source")
	}
}
