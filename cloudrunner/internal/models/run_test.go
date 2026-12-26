package models

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// The backend sends nulls for values it leaves to the simulation.
func TestRunRequestAcceptsNullsAndIgnoresUnknownFields(t *testing.T) {
	var req RunRequest
	body := `{"runId":"r","kind":"quick","source":"x","params":null,"seed":null,"steps":600,"dt":0.1,
		"recordEvery":null,"maxFrames":2000,"timeLimitSeconds":60,"cpuMillicores":1000,"memoryMb":1024,
		"outputPath":"runs/r","callbackUrl":"/runs/r/callback","bucket":"ignored"}`
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatal(err)
	}
	if req.Seed != nil || req.RecordEvery != nil || *req.Steps != 600 || *req.Dt != 0.1 || *req.TimeLimitSeconds != 60 {
		t.Fatalf("req = %+v", req)
	}
	if err := json.Unmarshal([]byte(`{"seed":1.5}`), &req); err == nil {
		t.Fatal("a fractional seed was accepted")
	}
}

// RunStatus is the callback body: optional fields are left out, never null,
// and stepsCompleted and cpuMillicores are always present.
func TestRunStatusShape(t *testing.T) {
	b, _ := json.Marshal(RunStatus{RunID: "r", Status: StatusQueued, CPUMillicores: 500})
	if string(b) != `{"runId":"r","status":"queued","stepsCompleted":0,"cpuMillicores":500}` {
		t.Fatalf("queued = %s", b)
	}
	start := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	end := start.Add(4200 * time.Millisecond)
	d := 5
	b, _ = json.Marshal(RunStatus{
		RunID: "r", Status: StatusCompleted, StepsCompleted: 600, StartedAt: &start, CompletedAt: &end,
		DurationSeconds: &d, CPUMillicores: 1000, OutputURI: "s3://chaox/runs/r", Summary: json.RawMessage(`{"a":1}`),
	})
	for _, want := range []string{`"startedAt":"2026-11-02T10:00:00Z"`, `"durationSeconds":5`, `"outputUri":"s3://chaox/runs/r"`, `"summary":{"a":1}`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("completed = %s, missing %s", b, want)
		}
	}
	if strings.Contains(string(b), "error") {
		t.Errorf("completed = %s", b)
	}
}

func TestTerminal(t *testing.T) {
	for status, want := range map[string]bool{
		StatusQueued: false, StatusRunning: false, StatusCompleted: true, StatusTimeLimit: true,
		StatusFailed: true, StatusCanceled: true, StatusError: true,
	} {
		if Terminal(status) != want {
			t.Errorf("Terminal(%s) != %v", status, want)
		}
	}
}
