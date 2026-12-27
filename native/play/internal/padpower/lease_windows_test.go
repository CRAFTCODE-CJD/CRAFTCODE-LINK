//go:build amd64

package padpower

import (
	"slices"
	"testing"
)

func TestLeaseKeepsOtherClientsSafe(t *testing.T) {
	const id = "ROOT\\USB\\0001"
	for _, tc := range []struct {
		name, start, reg          string
		idle, live, release, stop bool
		wantCalls                 []bool
		wantPower                 string
	}{
		{"approved", "disabled", "sleeping", true, true, true, true, []bool{true, false}, "sleeping"},
		{"first consent", "enabled", "active", true, true, true, true, []bool{false}, "sleeping"},
		{"ambiguous release", "disabled", "sleeping", true, true, false, true, []bool{true}, "lease-24"},
		{"another session started", "enabled", "active", true, true, true, false, nil, "busy"},
		{"already in use", "enabled", "active", false, true, true, true, nil, "busy"},
		{"lost owner", "disabled", "sleeping", true, false, true, true, nil, "sleeping"},
		{"disabled outside LINK", "disabled", "active", true, true, true, true, nil, "busy"},
		{"enabled outside LINK", "enabled", "sleeping", true, true, true, true, nil, "busy"},
		{"recovery unresolved", "disabled", "stopping", true, true, true, true, nil, "stopping"},
		{"blocked", "blocked", "active", true, true, true, true, nil, "busy"},
		{"second owner", "enabled", "busy", true, true, true, true, nil, "busy"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []bool
			state, power, idle := tc.start, tc.reg, tc.idle
			op := leaseIO{inspect: func() (string, string) { return id, state }, idle: func(d string) bool { return d == id && idle },
				power: func(p string) bool { power = p; return true },
				switchDevice: func(d string, on bool) bool {
					if d != id {
						t.Fatal("wrong controller")
					}
					calls = append(calls, on)
					if on {
						state = "enabled"
					} else {
						state = "disabled"
					}
					return true
				}}
			if op.begin(id, power, "lease-24", func() bool { return tc.live }) {
				if state != "enabled" || power != map[string]string{"active": "busy", "sleeping": "lease-24"}[tc.reg] {
					t.Fatal("unmarked lease")
				}
				idle = tc.stop
				op.end(id, tc.release)
			}
			if !slices.Equal(calls, tc.wantCalls) || power != tc.wantPower {
				t.Fatal(calls, power)
			}
		})
	}
}
func TestLeaseNeverRedirectsOrIgnoresFailedJournal(t *testing.T) {
	for _, same := range []bool{false, true} {
		op := leaseIO{inspect: func() (string, string) {
			if same {
				return "id", "enabled"
			}
			return "other", "enabled"
		},
			idle: func(string) bool { return true }, power: func(string) bool { return false },
			switchDevice: func(string, bool) bool { t.Fatal("unsafe power request"); return true }}
		if op.begin("id", "active", "lease-24", func() bool { return true }) || op.end("id", true) {
			t.Fatal("unexpected success")
		}
	}
}
