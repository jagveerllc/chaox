//go:build !linux

package executor

func makeNonDumpable() error { return nil }
