package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"testing"
)

func TestLogLinesHaveTheNamesThatLogServicesRead(t *testing.T) {
	before := slog.Default()
	t.Cleanup(func() { slog.SetDefault(before) })
	var out bytes.Buffer
	setUpLog(&out)
	log.Printf("run %s submitted", "r1")
	slog.Warn("status", "run", "r1", "error", errors.New("no answer"))
	slog.Error("broken")

	want := []map[string]string{
		{"severity": "INFO", "message": "run r1 submitted"},
		{"severity": "WARNING", "message": "status", "run": "r1", "error": "no answer"},
		{"severity": "ERROR", "message": "broken"},
	}
	lines := bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n"))
	if len(lines) != len(want) {
		t.Fatalf("lines = %s", out.String())
	}
	for i, line := range lines {
		var got map[string]string
		if err := json.Unmarshal(line, &got); err != nil {
			t.Fatalf("%s: %v", line, err)
		}
		if got["time"] == "" {
			t.Errorf("%s has no time", line)
		}
		for key, value := range want[i] {
			if got[key] != value {
				t.Errorf("%s: %s = %q, want %q", line, key, got[key], value)
			}
		}
	}
}
