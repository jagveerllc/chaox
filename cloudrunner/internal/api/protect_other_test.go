//go:build !linux

package api

func makeNonDumpable() error { return nil }
