//go:build amd64

package padpower

import (
	"slices"
	"testing"
	"time"
)

// No real registry, service, process, PnP, controller or timers.
func TestLeaseRecoveryRequiresProtectedMarkerAndStableIdle(t *testing.T) {
	const instance = "ROOT\\USB\\0001"
	for _, step := range []string{
		"orphan", "owner alive", "PID reused", "journal changed", "changed instance",
		"manual disable", "imported", "late connection", "lost registry", "PnP veto",
	} {
		t.Run(step, func(t *testing.T) {
			phase, checks, attempts := 0, 0, 0
			state, mark := "enabled", "lease-24"
			var waits []time.Duration
			io := leaseIO{
				inspect: func() (string, string) {
					if step == "changed instance" {
						return "ROOT\\USB\\0002", state
					}
					if step == "manual disable" {
						return instance, "disabled"
					}
					return instance, state
				},
				idle: func(id string) bool {
					checks++
					return id == instance && step != "imported" && (step != "late connection" || checks == 1)
				},
				power: func(value string) bool {
					if step == "lost registry" {
						return false
					}
					mark = value
					return true
				},
				switchDevice: func(id string, on bool) bool {
					attempts++
					if id != instance || on || mark != "stopping" || phase != 2 || checks != 2 {
						t.Fatal("mutation without proof")
					}
					if step == "PnP veto" {
						return false
					}
					state = "disabled"
					return true
				},
			}
			ok := io.recover(instance, mark, func(pid uint32) bool {
				return pid == 24 && step != "owner alive" && (step != "PID reused" || phase == 0)
			}, func() bool { return step != "journal changed" || phase < 2 }, func(d time.Duration) {
				waits = append(waits, d)
				phase++
			})
			if ok != (step == "orphan") || attempts > 1 || attempts != 0 && step != "orphan" && step != "PnP veto" {
				t.Fatal(ok, attempts, mark)
			}
			if ok && (mark != "sleeping" || state != "disabled" || !slices.Equal(waits, []time.Duration{3 * time.Second, 250 * time.Millisecond})) {
				t.Fatal("incomplete cleanup", mark, state, waits)
			}
			if (step == "imported" || step == "late connection" || step == "PnP veto") && mark != "busy" {
				t.Fatal("unsafe automatic retry")
			}
		})
	}
}

func TestRecoveryNeverUsesSharedStateOrMalformedLease(t *testing.T) {
	for _, mark := range []string{"active", "waking", "busy", "stopping", "sleeping", "", "lease-0", "lease-4", "lease-024", "lease-4294967296", "lease-24 ", "lease--1", "lease-3:4"} {
		no := func() bool { t.Fatal("unexpected access", mark); return false }
		if Leased(mark) || (leaseIO{}).recover(installFakeID, mark, func(uint32) bool { return no() }, no, func(time.Duration) { no() }) {
			t.Fatal(mark)
		}
	}
}
