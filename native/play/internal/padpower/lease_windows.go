//go:build amd64

package padpower

import (
	"strconv"
	"strings"
	"time"
)

// Only the protected service writes a lease, and only after it has actually
// enabled the registered controller. Never infer ownership from "enabled",
// "busy", a previous release error or a user-writable application file.
func leasePID(mark string) uint32 {
	s, ok := strings.CutPrefix(mark, "lease-")
	if !ok || len(s) > 10 {
		return 0
	}
	pid, err := strconv.ParseUint(s, 10, 32)
	if err != nil || pid <= 4 || strconv.FormatUint(pid, 10) != s {
		return 0
	}
	return uint32(pid)
}

func Leased(mark string) bool { return leasePID(mark) != 0 }

// A lease belongs to one explicitly approved local XInput turn. The service
// only services this user on the exact controller enrolled at setup. Never
// resume power management automatically after signs of shared use.
type leaseIO struct {
	inspect      func() (string, string)
	idle         func(string) bool
	power        func(string) bool
	switchDevice func(string, bool) bool
}

func liveIO() leaseIO { return leaseIO{Inspect, Idle, SetPower, SetEnabled} }

func (io leaseIO) begin(id, previous, mark string, alive func() bool) bool {
	device, state := io.inspect()
	if device != id || id == "" || !alive() || !Leased(mark) {
		return false
	}
	switch previous {
	case "sleeping":
		if state != "disabled" {
			io.power("busy")
			return false
		}
		if !io.power("waking") {
			return false
		}
		if !alive() {
			io.power("sleeping")
			return false
		}
		if !io.switchDevice(id, true) {
			// Do not guess who changed a device during the transition.
			io.power("busy")
			return false
		}
	case "active":
		if state != "enabled" {
			io.power("busy")
			return false
		}
	default:
		return false
	}
	device, state = io.inspect()
	if device != id || state != "enabled" || !io.idle(id) {
		io.power("busy")
		return false
	}
	if previous == "active" {
		// During initial enrollment the driver was already on. Only an
		// explicit release may put it to sleep, never a recovered lease.
		return io.power("busy") && alive()
	}
	// If EOF arrived during startup the service still observes the pinned
	// client exit. A late loss must not strand the controller we just woke.
	return io.power(mark)
}
func (io leaseIO) end(id string, confirmed bool) bool {
	if !confirmed || id == "" {
		return false
	}
	device, state := io.inspect()
	if device != id || state != "enabled" || !io.idle(id) {
		io.power("busy")
		return false
	}
	if !io.power("stopping") {
		return false
	}
	// SetEnabled also checks the instance, driver pins and idle condition
	// immediately before calling PnP. No force or disconnect-all operation.
	if !io.switchDevice(id, false) {
		io.power("busy")
		return false
	}
	device, state = io.inspect()
	if device == id && state == "disabled" {
		return io.power("sleeping")
	}
	io.power("busy")
	return false
}

// An unexpected exit is not a release acknowledgement. Allow the independent
// input process and its VIIPER job to drain first. Then independently prove
// loss of the exact lease, no claim by another caller and stable idle. Never
// poll a busy controller until a foreign device goes away.
func (io leaseIO) recover(id, mark string, gone func(uint32) bool, current func() bool, wait func(time.Duration)) bool {
	pid := leasePID(mark)
	if id == "" || pid == 0 || !current() || !gone(pid) {
		return false
	}
	wait(3 * time.Second)
	if !current() || !gone(pid) {
		return false
	}
	device, state := io.inspect()
	if device != id || state != "enabled" || !io.idle(id) {
		if current() {
			io.power("busy")
		}
		return false
	}
	wait(250 * time.Millisecond)
	return current() && gone(pid) && io.end(id, true)
}
