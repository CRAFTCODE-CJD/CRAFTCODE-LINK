package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPendingDownloadGatePreflightsEveryOwnedProfileBeforeErase(t *testing.T) {
	for _, scope := range []string{"default", "named", "moved", "stage", "previous"} {
		t.Run(scope, func(t *testing.T) {
			root := t.TempDir()
			base := filepath.Join(root, "AppData")
			main := filepath.Join(base, product)
			named := filepath.Join(main, "profiles", "demo")
			moved := filepath.Join(root, "moved", "CRAFTCODE LINK Data")
			previous := filepath.Join(root, "previous", "CRAFTCODE LINK Data")
			stage := filepath.Join(root, ".craftcode-link-move-"+securityOwnerA)
			securityMarker(t, moved, securityOwnerA)
			securityMarker(t, previous, securityOwnerA)
			securityMarker(t, stage, securityOwnerA)
			securityJSON(t, filepath.Join(main, locationFile), map[string]any{
				"version": 1, "product": product, "owner": securityOwnerA, "directory": moved,
				"previousDirectories": []string{previous}, "retainedStages": []string{stage},
			})
			for _, profile := range []string{main, named, moved, previous, stage} {
				file(t, filepath.Join(profile, "history.sqlite"))
				file(t, filepath.Join(profile, "Cache", "owned"))
			}
			owner := map[string]string{"default": main, "named": named, "moved": moved, "stage": stage, "previous": previous}[scope]
			// Its contents need not be parseable. An unreadable or damaged
			// receipt is not permission to erase that sole journal copy.
			record := filepath.Join(owner, pendingDownloadsDirectory, "unknown.json")
			file(t, record)
			external := filepath.Join(root, "Downloads", "CRAFTCODE LINK", "demo")
			file(t, filepath.Join(external, ".link-demo.part"))
			file(t, filepath.Join(external, "complete.bin"))
			if err := cleanProfiles(base, true); !errors.Is(err, pendingDownloadCleanup) {
				t.Fatalf("expected refusal, got %v", err)
			}
			for _, profile := range []string{main, named, moved, previous, stage} {
				exists(t, filepath.Join(profile, "history.sqlite"), true)
				exists(t, filepath.Join(profile, "Cache", "owned"), true)
			}
			exists(t, record, true)
			// The user may choose to keep the profile and uninstall; the
			// cache-only operation must preserve the unresolved record.
			if err := cleanProfiles(base, false); err != nil {
				t.Fatal(err)
			}
			exists(t, record, true)
			exists(t, filepath.Join(main, "history.sqlite"), true)
			exists(t, filepath.Join(external, "complete.bin"), true)
			exists(t, filepath.Join(external, ".link-demo.part"), true)
			// Represent only the app's completed safe-cleanup callback here.
			// The native helper itself never removes external file names.
			if err := os.Remove(record); err != nil {
				t.Fatal(err)
			}
			if err := cleanProfiles(base, true); err != nil {
				t.Fatal(err)
			}
			exists(t, main, false)
			exists(t, filepath.Join(external, "complete.bin"), true)
			exists(t, filepath.Join(external, ".link-demo.part"), true)
		})
	}
}

func TestPendingDownloadGateRefusesRedirectedOrNonDirectoryJournal(t *testing.T) {
	for _, linked := range []bool{false, true} {
		t.Run(map[bool]string{false: "file", true: "directory-link"}[linked], func(t *testing.T) {
			root := t.TempDir()
			base := filepath.Join(root, "AppData")
			main := filepath.Join(base, product)
			file(t, filepath.Join(main, "history.sqlite"))
			other := filepath.Join(root, "other")
			file(t, filepath.Join(other, "keep"))
			journal := filepath.Join(main, pendingDownloadsDirectory)
			if linked {
				securityDirectoryLink(t, journal, other)
			} else {
				file(t, journal)
			}
			if err := cleanProfiles(base, true); !errors.Is(err, pendingDownloadCleanup) {
				t.Fatalf("expected refusal, got %v", err)
			}
			exists(t, filepath.Join(main, "history.sqlite"), true)
			exists(t, filepath.Join(other, "keep"), true)
			exists(t, journal, true)
		})
	}
}

func TestPendingDownloadGateRefusesUnreachableMigrationParent(t *testing.T) {
	root := t.TempDir()
	base := filepath.Join(root, "AppData")
	main := filepath.Join(base, product)
	file(t, filepath.Join(main, "history.sqlite"))
	securityJSON(t, filepath.Join(main, locationFile), map[string]any{
		"version": 1, "product": product, "owner": securityOwnerA, "directory": main,
		"pending": map[string]any{
			"directory": filepath.Join(root, "disconnected", "CRAFTCODE LINK Data"),
			"from":      main, "token": securityOwnerA,
		},
	})
	if err := cleanProfiles(base, true); !errors.Is(err, pendingDownloadCleanup) {
		t.Fatalf("expected refusal, got %v", err)
	}
	exists(t, filepath.Join(main, "history.sqlite"), true)
}
