//go:build !amd64

package main

func usbipStatus() string        { return "unknown" }
func managedSleep() bool         { return false }
func powerCommand(string) string { return "unsupported" }
