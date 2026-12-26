//go:build linux

package executor

import "syscall"

func makeNonDumpable() error {
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, 4, 0, 0); errno != 0 { // PR_SET_DUMPABLE
		return errno
	}
	return nil
}
