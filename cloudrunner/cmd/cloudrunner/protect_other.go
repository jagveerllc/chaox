//go:build !linux

package main

// protectProcess is a no-op outside Linux (the process executor targets
// Linux containers).
func protectProcess() error { return nil }
