package main

import (
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// cgroupMemoryFiles hold the container's memory limit: cgroup v2, then v1.
var cgroupMemoryFiles = []string{"/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"}

// setMemoryLimit sets the Go runtime's soft memory limit to 90% of the
// container's, unless GOMEMLIMIT is set or there is no limit. It returns the
// limit it set (0 for none).
func setMemoryLimit() int64 {
	if os.Getenv("GOMEMLIMIT") != "" {
		return 0
	}
	limit := containerMemoryLimit(os.ReadFile)
	if limit <= 0 {
		return 0
	}
	soft := limit / 10 * 9
	debug.SetMemoryLimit(soft)
	return soft
}

// containerMemoryLimit reads the cgroup memory limit, or 0 when there is none
// ("max", an unset v1 limit, or no cgroup files).
func containerMemoryLimit(read func(string) ([]byte, error)) int64 {
	for _, path := range cgroupMemoryFiles {
		b, err := read(path)
		if err != nil {
			continue
		}
		v := strings.TrimSpace(string(b))
		if v == "max" {
			return 0
		}
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n <= 0 || n >= 1<<60 { // v1 reports "no limit" as a huge number
			return 0
		}
		return n
	}
	return 0
}
