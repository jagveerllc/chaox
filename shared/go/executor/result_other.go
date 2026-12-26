//go:build !unix

package executor

import (
	"io"
	"os"
	"path/filepath"
	"strings"
)

// readResultAt is the best effort where openat isn't available: a regular
// file only (checked without following links), at most limit bytes.
func readResultAt(ws *os.File, name string, limit int64) string {
	path := filepath.Join(ws.Name(), name)
	if st, err := os.Lstat(path); err != nil || !st.Mode().IsRegular() {
		return ""
	}
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	b, _ := io.ReadAll(io.LimitReader(f, limit))
	return strings.TrimSpace(string(b))
}
