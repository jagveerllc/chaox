// Package models holds the cloudrunner's JSON shapes: the API the backend
// calls (C10, docs/CONTRACTS.md "Backend ↔ CloudRunner Service"), and the
// protocol between the cloudrunner and its run workers.
package models

import (
	"encoding/json"
	"time"
)

// CheckRequest is POST /check. Unknown fields are ignored.
type CheckRequest struct {
	CheckID string `json:"checkId"`
	// PersonID says whose check it is: places and time are shared by person.
	PersonID string          `json:"personId"`
	Source   string          `json:"source"`
	Params   json.RawMessage `json:"params,omitempty"`
	Seed     *int64          `json:"seed,omitempty"`
	// Static stops the check before it runs any of the code.
	Static bool `json:"static,omitempty"`
	// Data are the simulation version's data files (C16), if any.
	Data []DataFile `json:"data,omitempty"`
}

// DataFile is one data file of a check or run (C16): the name the code reads
// it by (cx.data), its size and sha256, and the key of its object, which
// must be simulations/<uuid>/data/<sha256>. The task's worker fetches it
// through the cloudrunner (GET /v1/tasks/{task}/data/{name}) and checks the
// size and sha256 before the simulation starts.
type DataFile struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Sha256 string `json:"sha256"`
	Key    string `json:"key"`
}

// WorkerDataFile is a data file as the worker sees it: no storage key.
type WorkerDataFile struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Sha256 string `json:"sha256"`
}

// RunRequest is POST /run. Unknown fields are ignored; null or absent
// optional values fall back to the simulation's settings (steps, dt,
// recordEvery), a random seed, or the kind's limits.
type RunRequest struct {
	RunID  string          `json:"runId"`
	Kind   string          `json:"kind"` // quick | batch
	Source string          `json:"source"`
	Params json.RawMessage `json:"params,omitempty"`
	// Changes are the live parameters' values from a step on, a list of
	// {step, params}. chaox checks them, as it does the params.
	Changes          json.RawMessage `json:"changes,omitempty"`
	Seed             *int64          `json:"seed,omitempty"`
	Steps            *int64          `json:"steps,omitempty"`
	Dt               *float64        `json:"dt,omitempty"`
	RecordEvery      *int64          `json:"recordEvery,omitempty"`
	MaxFrames        *int64          `json:"maxFrames,omitempty"`
	TimeLimitSeconds *float64        `json:"timeLimitSeconds,omitempty"`
	CPUMillicores    int             `json:"cpuMillicores"`
	MemoryMB         int             `json:"memoryMb"`
	// OutputPath must be runs/{runId}, the default.
	OutputPath string `json:"outputPath"`
	// CallbackURL is a path appended to CALLBACK_BASE_URL, or an absolute URL
	// with its origin. Default /runs/{runId}/callback.
	CallbackURL string `json:"callbackUrl"`
	// Data are the data files of the version the run runs (C16), if any.
	Data []DataFile `json:"data,omitempty"`
}

// Run statuses (C10).
const (
	StatusQueued    = "queued"
	StatusRunning   = "running"
	StatusCompleted = "completed"
	StatusTimeLimit = "time_limit"
	StatusFailed    = "failed"
	StatusCanceled  = "canceled"
	StatusError     = "error"
)

// Terminal reports whether status is a final one.
func Terminal(status string) bool {
	switch status {
	case StatusCompleted, StatusTimeLimit, StatusFailed, StatusCanceled, StatusError:
		return true
	}
	return false
}

// RunAccepted is the 202 body of POST /run.
type RunAccepted struct {
	RunID  string `json:"runId"`
	Status string `json:"status"`
}

// RunStatus is GET /run/{runId} and the callback body.
type RunStatus struct {
	RunID          string `json:"runId"`
	Status         string `json:"status"`
	StepsCompleted int64  `json:"stepsCompleted"`
	// StartedAt and CompletedAt are when the run's container (or process)
	// started and ended; DurationSeconds is the time between them, whole
	// seconds rounded up, once it has ended. Billing is CPUMillicores/1000
	// cores for DurationSeconds.
	StartedAt       *time.Time `json:"startedAt,omitempty"`
	CompletedAt     *time.Time `json:"completedAt,omitempty"`
	DurationSeconds *int       `json:"durationSeconds,omitempty"`
	CPUMillicores   int        `json:"cpuMillicores"`
	// OutputURI is the C4 recording's prefix; set for completed, time_limit
	// and failed runs that recorded something.
	OutputURI string          `json:"outputUri,omitempty"`
	Summary   json.RawMessage `json:"summary,omitempty"`
	// Error is the C1 error of a failed run, or {"message", "phase"?} for an
	// error (out of memory, killed, lost).
	Error json.RawMessage `json:"error,omitempty"`
}

// ErrorResponse is returned with 4xx and 5xx codes.
type ErrorResponse struct {
	Error string `json:"error"`
	// Code tells some errors apart (POST /check's check-not-started).
	Code string `json:"code,omitempty"`
}

// HealthResponse is GET /health.
type HealthResponse struct {
	Status     string    `json:"status"`
	Version    string    `json:"version"`
	Timestamp  time.Time `json:"timestamp"`
	Executor   string    `json:"executor"`
	Storage    string    `json:"storage"`
	Kubernetes bool      `json:"kubernetes"`
}

// WorkerInput is what a run worker fetches, once, from
// GET {worker}/v1/tasks/{task}/input.
type WorkerInput struct {
	Kind     string          `json:"kind"` // check | quick | batch
	ID       string          `json:"id"`   // the runId or checkId
	Source   string          `json:"source"`
	Filename string          `json:"filename"`
	Params   json.RawMessage `json:"params,omitempty"`
	Seed     *int64          `json:"seed,omitempty"`
	// Checks only: read the source, without running any of it.
	Static bool `json:"static,omitempty"`
	// Runs only (null: the simulation's settings or chaox's defaults).
	Changes     json.RawMessage `json:"changes,omitempty"`
	Steps       *int64          `json:"steps,omitempty"`
	Dt          *float64        `json:"dt,omitempty"`
	RecordEvery *int64          `json:"recordEvery,omitempty"`
	MaxFrames   *int64          `json:"maxFrames,omitempty"`
	// TimeLimitSeconds is the run's own wall-clock limit, counted by the
	// worker from when the simulation starts: chaox stops between steps when
	// it is reached (time_limit), and the worker kills a step that runs past
	// it by more than a grace period.
	TimeLimitSeconds float64 `json:"timeLimitSeconds"`
	MemoryMB         int     `json:"memoryMb"`
	CPUMillicores    int     `json:"cpuMillicores"`
	// LimitMemory asks the worker to cap the simulation's address space
	// itself (the process executor has no cgroup limit per run).
	LimitMemory    bool  `json:"limitMemory"`
	MaxOutputBytes int64 `json:"maxOutputBytes"`
	// Data lists the data files to fetch (GET .../data/{name}) into a fresh,
	// read-only directory before the simulation starts (C16).
	Data []WorkerDataFile `json:"data,omitempty"`
}

// WorkerProgress is POST {worker}/v1/tasks/{task}/progress.
type WorkerProgress struct {
	StepsCompleted int64 `json:"stepsCompleted"`
}

// Reasons a worker gives when it ends without a recording.
const (
	FinishTimeLimit = "time_limit" // a step or summary() ran past the time limit and was killed
	// FinishKilled: the simulation process died from a signal: SIGKILL
	// (often out of memory) whenever, any other once its code had started.
	FinishKilled = "killed"
	// FinishExited: the simulation process ended without a usable recording
	// after its code had started: it exited (any code), the runtime failed
	// under it, or it removed or replaced its recording. Charged.
	FinishExited = "exited"
	// FinishInternal: the worker or the image failed before the
	// simulation's code started (chaox not importable, a data file that
	// couldn't be fetched). Not charged.
	FinishInternal = "internal"
	// FinishOutputLimit: the recording is larger than maxOutputBytes, so the
	// worker uploaded nothing.
	FinishOutputLimit = "output_limit"
)

// WorkerFinish is POST {worker}/v1/tasks/{task}/finish, the worker's last
// request. After it the task's token no longer works.
type WorkerFinish struct {
	// ExitCode follows the chaox CLI (C6): 0 completed or time_limit, 1
	// failed, 2 parameters refused (nothing run), 3 internal error.
	ExitCode int `json:"exitCode"`
	// Error is the C1 error when the simulation failed without a recording
	// (its code didn't load, or its parameters were refused).
	Error json.RawMessage `json:"error,omitempty"`
	// Reason and Message explain an end without a recording or error.
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
	// Signal is the signal that ended the simulation process, if any.
	Signal int `json:"signal,omitempty"`
}
