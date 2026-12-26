package main

import (
	"errors"
	"testing"
)

func TestContainerMemoryLimit(t *testing.T) {
	files := func(m map[string]string) func(string) ([]byte, error) {
		return func(p string) ([]byte, error) {
			if v, ok := m[p]; ok {
				return []byte(v), nil
			}
			return nil, errors.New("missing")
		}
	}
	for name, tc := range map[string]struct {
		files map[string]string
		want  int64
	}{
		"v2 limit":    {map[string]string{"/sys/fs/cgroup/memory.max": "536870912\n"}, 536870912},
		"v2 no limit": {map[string]string{"/sys/fs/cgroup/memory.max": "max\n"}, 0},
		"v1 limit":    {map[string]string{"/sys/fs/cgroup/memory/memory.limit_in_bytes": "268435456"}, 268435456},
		"v1 no limit": {map[string]string{"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712"}, 0},
		"no cgroup":   {nil, 0},
	} {
		if got := containerMemoryLimit(files(tc.files)); got != tc.want {
			t.Errorf("%s: %d, want %d", name, got, tc.want)
		}
	}
}
