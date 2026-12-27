//go:build amd64

package padpower

import (
	"os"
	"path/filepath"
	"testing"
)

// Optional real Windows smoke check. Only read standard locations and ACLs.
// Never access physical devices or require administrative consent in tests.
func TestProgramFilesReadOnlyPreflight(t *testing.T) {
	if os.Getenv("LINK_TEST_PAD_PREFLIGHT") != "1" {
		t.Skip("opt in to read Program Files ACLs")
	}
	exe := InstalledPath()
	if exe == "" || !installUserSID(LocalSID()) {
		t.Fatal("no local installation path or unsupported user type")
	}
	release, ok := installParents(filepath.Dir(exe))
	if !ok {
		t.Fatal("could not validate Program Files ancestors")
	}
	defer release()
	for _, a := range []installAccess{installFiles, installKey, installServiceAccess(LocalSID())} {
		sd, err := a.descriptor()
		if err != nil || sd == nil {
			t.Fatal("descriptor")
		}
		acl, _, err := sd.DACL()
		if err != nil || acl == nil || acl.AceCount != 3 {
			t.Fatal("permissions")
		}
	}
}
