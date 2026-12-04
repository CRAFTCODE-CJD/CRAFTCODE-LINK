package main

import (
	"errors"
	"io"
	"os"
)

const pendingDownloadsDirectory = "pending-downloads-v1"

// A receipt is the only authority to consider deleting an unfinished file
// outside the profile. The native installer has intentionally no external
// file-deletion path. Keep the profile intact if LINK still has any receipts,
// including malformed or redirected journals which cannot be verified.
var pendingDownloadCleanup = errors.New("unfinished download receipts require LINK cleanup")

func checkPendingDownloads(root *os.Root) error {
	before, err := root.Lstat(pendingDownloadsDirectory)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !before.IsDir() || linklike(before) {
		return pendingDownloadCleanup
	}
	journal, err := root.OpenRoot(pendingDownloadsDirectory)
	if err != nil {
		return pendingDownloadCleanup
	}
	defer journal.Close()
	after, err := journal.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		return pendingDownloadCleanup
	}
	dir, err := journal.Open(".")
	if err != nil {
		return pendingDownloadCleanup
	}
	defer dir.Close()
	names, err := dir.Readdirnames(1)
	if len(names) == 0 && errors.Is(err, io.EOF) {
		return nil
	}
	return pendingDownloadCleanup
}
