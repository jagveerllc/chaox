//go:build linux

package main

import "syscall"

// prSetDumpable is PR_SET_DUMPABLE from <linux/prctl.h>.
const prSetDumpable = 4

// protectProcess marks the process non-dumpable: /proc/<pid>/environ, mem and
// fd become unreadable to other processes of the same user, such as the
// process executor's simulations. Children are dumpable again after exec.
func protectProcess() error {
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetDumpable, 0, 0); errno != 0 {
		return errno
	}
	return nil
}
