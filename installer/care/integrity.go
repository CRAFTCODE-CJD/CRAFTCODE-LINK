// Version-specific digests supplied by the release packager to the maintenance helper.
package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

//go:embed build-inventory.json
var buildInventory []byte

var inconsistentPayload = errors.New("application version files are inconsistent")

type buildComponent struct {
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

func verifyBuildInventory(root string) error {
	var inventory map[string]buildComponent
	if err := json.Unmarshal(buildInventory, &inventory); err != nil || inventory == nil {
		return inconsistentPayload
	}
	// An empty inventory belongs only to the source-built test/maintenance
	// fixtures. package-setup.py always supplies a nonempty verified inventory.
	if len(inventory) == 0 {
		return nil
	}
	if len(inventory) > 132 { // src/install-integrity.cjs
		return inconsistentPayload
	}
	names, err := paths()
	if err != nil {
		return inconsistentPayload
	}
	allowed := make(map[string]bool)
	for _, name := range names {
		allowed[name] = true
	}
	for _, name := range []string{"BUILD-INFO.json", "CRAFTCODE-LINK.exe", "resources/app/package.json", "resources/app/bin/link-peer-turn.exe", "resources/app/bin/link-audio.exe", "resources/app/bin/link-overlay.exe", "resources/app/bin/link-game.exe", "resources/app/bin/wintun.dll", "resources/app/bin/link-route-watch.exe"} {
		if _, present := inventory[name]; !present {
			return inconsistentPayload
		}
	}
	for name, record := range inventory {
		if !allowed[name] || record.Bytes < 1 || record.Bytes > 512*1024*1024 || len(record.SHA256) != 64 || strings.ToLower(record.SHA256) != record.SHA256 {
			return inconsistentPayload
		}
		if _, err := hex.DecodeString(record.SHA256); err != nil {
			return inconsistentPayload
		}
		file := filepath.Join(root, filepath.FromSlash(name))
		if err := checkStagedFile(file); err != nil {
			return inconsistentPayload
		}
		f, err := os.Open(file)
		if err != nil {
			return inconsistentPayload
		}
		stat, statErr := f.Stat()
		if statErr != nil || !stat.Mode().IsRegular() || stat.Size() != record.Bytes {
			f.Close()
			return inconsistentPayload
		}
		hash := sha256.New()
		n, readErr := io.Copy(hash, io.LimitReader(f, record.Bytes+1))
		closeErr := f.Close()
		if readErr != nil || closeErr != nil || n != record.Bytes || hex.EncodeToString(hash.Sum(nil)) != record.SHA256 {
			return inconsistentPayload
		}
	}
	return nil
}
