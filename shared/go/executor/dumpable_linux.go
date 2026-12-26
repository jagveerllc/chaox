//go:build linux

package executor

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"time"
)

// waitNonDumpable reports whether process pid became non-dumpable within
// wait. A non-dumpable process's /proc entries belong to root, so this user
// can no longer open its environ or fd/0. Descriptors opened before then stay
// open (see Task.Secret). As root nothing can be told (root reads every
// process's environ), so it says yes at once.
func waitNonDumpable(pid int, wait time.Duration) bool {
	if os.Geteuid() == 0 {
		return true
	}
	path := fmt.Sprintf("/proc/%d/environ", pid)
	deadline := time.Now().Add(wait)
	for {
		f, err := os.Open(path)
		switch {
		case err == nil:
			f.Close()
		case errors.Is(err, fs.ErrPermission):
			return true
		default:
			return false // gone
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(2 * time.Millisecond)
	}
}
