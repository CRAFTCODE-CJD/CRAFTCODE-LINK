package main

import (
	"fmt"
	"os"
)

func main() {
	mode := "probe"
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	switch mode {
	case "probe":
		printProbe()
	case "selftest":
		backend := &MockBackend{}
		sup := NewSupervisor(backend)
		id, err := sup.Ensure(1)
		if err != nil {
			fmt.Fprintln(os.Stderr, "selftest failed:", err)
			os.Exit(1)
		}
		if err := sup.Apply(1, Report{Buttons: 0x1000, LX: 100, LY: -100}); err != nil {
			fmt.Fprintln(os.Stderr, "selftest apply failed:", err)
			os.Exit(1)
		}
		if err := sup.Neutralize(1, "HOST_FOCUS_LOST"); err != nil {
			fmt.Fprintln(os.Stderr, "selftest neutralize failed:", err)
			os.Exit(1)
		}
		id2, err := sup.Ensure(1)
		if err != nil || id != id2 {
			fmt.Fprintln(os.Stderr, "selftest identity was not preserved")
			os.Exit(1)
		}
		sup.Emergency("EMERGENCY_STOP")
		fmt.Println("PASS mock lifecycle: create-neutral-identity-preserved-emergency")
	default:
		fmt.Fprintln(os.Stderr, "usage: system-input-poc [probe|selftest]")
		os.Exit(2)
	}
}
