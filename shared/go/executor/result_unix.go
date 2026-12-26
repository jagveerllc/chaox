//go:build unix

package executor

import (
	"io"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// readResultAt reads the task's result file name under the workspace
// descriptor ws, at most limit bytes, only if it is a regular file. It never
// follows a link (a task could point its result at /proc/self/environ, which
// the service would resolve as itself) and never blocks on a FIFO.
func readResultAt(ws *os.File, name string, limit int64) string {
	fd, err := unix.Openat(int(ws.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return ""
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		return ""
	}
	b, _ := io.ReadAll(io.LimitReader(f, limit))
	return strings.TrimSpace(string(b))
}
