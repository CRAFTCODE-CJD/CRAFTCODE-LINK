package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func integrityFixture(t *testing.T) []string {
	t.Helper()
	oldCatalog, oldInventory := catalog, buildInventory
	t.Cleanup(func() { catalog, buildInventory = oldCatalog, oldInventory })
	names := []string{"BUILD-INFO.json", "CRAFTCODE-LINK.exe", "resources/app/package.json", "resources/app/bin/link-peer-turn.exe", "resources/app/bin/link-audio.exe", "resources/app/bin/link-overlay.exe", "resources/app/bin/link-game.exe", "resources/app/bin/wintun.dll", "resources/app/bin/link-route-watch.exe"}
	catalog = strings.Join(names, "\n")
	data := []byte("sample")
	hash := sha256.Sum256(data)
	inventory := make(map[string]buildComponent)
	for _, name := range names {
		inventory[name] = buildComponent{int64(len(data)), hex.EncodeToString(hash[:])}
	}
	var err error
	buildInventory, err = json.Marshal(inventory)
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func TestVersionInventoryRejectsStaleStageBeforeFreshInstall(t *testing.T) {
	integrityFixture(t)
	p := filepath.Join(t.TempDir(), "installed")
	base, staged := prepare(t, p)
	file := filepath.Join(staged, "BUILD-INFO.json")
	// Identical size to the official version bytes, but a different digest.
	if err := os.WriteFile(file, []byte("broken"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := commit(p, base); !errors.Is(err, inconsistentPayload) {
		t.Fatalf("expected inventory rejection: %v", err)
	}
	exists(t, p, false)
	if err := os.WriteFile(file, []byte("sample"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := commit(p, base); err != nil {
		t.Fatal(err)
	}
	if err := verifyBuildInventory(p); err != nil {
		t.Fatal(err)
	}
}

func TestVersionInventoryPreservesExistingInstallAndRepairsMismatch(t *testing.T) {
	names := integrityFixture(t)
	p := filepath.Join(tempRepairDir(t), "installed")
	for _, name := range append(names, "Uninstall.exe") {
		item := filepath.Join(p, filepath.FromSlash(name))
		file(t, item)
		if err := os.WriteFile(item, []byte("old-version"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	personal := filepath.Join(p, dataDirectory, "fixture.txt")
	file(t, personal)
	base := seedRepair(t, p)
	staged := filepath.Join(filepath.Dir(p), base)
	helper := filepath.Join(staged, "resources/app/bin/link-peer-turn.exe")
	if err := os.WriteFile(helper, []byte("broken"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := repair(p, base); !errors.Is(err, inconsistentPayload) {
		t.Fatalf("expected version rejection: %v", err)
	}
	for _, name := range append(names, "Uninstall.exe") {
		got, err := os.ReadFile(filepath.Join(p, name))
		if err != nil || string(got) != "old-version" {
			t.Fatalf("old install changed: %s (%v)", name, err)
		}
	}
	if err := os.WriteFile(helper, []byte("sample"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := repair(p, base); err != nil {
		t.Fatal(err)
	}
	if err := verifyBuildInventory(p); err != nil {
		t.Fatal(err)
	}
	exists(t, personal, true)
}
