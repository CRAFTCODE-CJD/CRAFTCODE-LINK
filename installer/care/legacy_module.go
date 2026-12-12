package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// 0.7.18 shipped this module. A later update left it behind when its name
// disappeared from the new payload catalog. No wildcard or user-supplied path.
const legacyModule = "resources/app/src/renderer/release-code.mjs"
const legacySHA256 = "8e8abfb67ffbc7660cccde9b6e0ee5c5f52485ed9dc2646413b3c37991c7888e"

func removeLegacyModule(p string, dirs map[string]bool) error {
	name := filepath.FromSlash(legacyModule)
	file := filepath.Join(p, name)
	if err := safeChain(file); err != nil {
		return nil // Never follow a redirected legacy path.
	}
	root, err := os.OpenRoot(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	info, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || linklike(info) || info.Size() != 777 {
		return nil
	}
	if err := removeKnownModule(root, name, info); err != nil {
		return err
	}
	for dir := filepath.Dir(file); dir != p; dir = filepath.Dir(dir) {
		dirs[dir] = true
	}
	return nil
}

func matchesLegacyModule(file *os.File, expected os.FileInfo) bool {
	info, err := file.Stat()
	if err != nil || !os.SameFile(info, expected) {
		return false
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, expected.Size()+1))
	return err == nil && n == expected.Size() && fmt.Sprintf("%x", h.Sum(nil)) == legacySHA256
}
