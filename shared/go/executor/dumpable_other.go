//go:build !linux

package executor

import "time"

// waitNonDumpable is Linux-only (the process executor targets Linux
// containers); elsewhere the secret is written at once.
func waitNonDumpable(int, time.Duration) bool { return true }
