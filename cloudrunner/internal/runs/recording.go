package runs

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/chaox/cloudrunner/internal/models"
)

// RunJSON is the manifest of a C4 recording. A run uploads it last: it
// commits the recording, and the run's status comes from it.
const RunJSON = "run.json"

var framePattern = regexp.MustCompile(`^frames/[0-9]{6}\.cxf\.gz$`)

// LLMFilename holds a run's cx.llm() calls (C18), listed in run.json's llm.
const LLMFilename = "llm.jsonl"

// Per-file caps; every file also counts toward RUN_MAX_OUTPUT_MB.
const (
	maxRunJSONBytes = 4 << 20
	maxSimPyBytes   = 1 << 20
	maxFrameBytes   = 64 << 20
	// MaxCheckResultBytes caps a check's C5 result.
	MaxCheckResultBytes = 2 << 20
)

// FileLimit returns the most a run may upload to path, or 0 when the path is
// not a C4 file name: run.json, sim.py, metrics.csv, logs.jsonl, llm.jsonl (a
// run's model calls, C18) and frames/NNNNNN.cxf.gz. Nothing else can be
// written under a run's output.
func FileLimit(path string, total int64) int64 {
	switch {
	case path == RunJSON:
		return min(maxRunJSONBytes, total)
	case path == SimFilename:
		return min(maxSimPyBytes, total)
	case path == "metrics.csv", path == "logs.jsonl", path == LLMFilename:
		return total
	case framePattern.MatchString(path):
		return min(maxFrameBytes, total)
	}
	return 0
}

// recording is what the cloudrunner reads from a run.json.
type recording struct {
	Status         string
	StepsCompleted int64
	Summary        json.RawMessage
	Error          json.RawMessage
}

// parseRunJSON validates a run.json: a chaox-run/1 manifest with a final
// status, whose frames, metrics and logs files were all uploaded (checked
// when uploaded is not nil).
func parseRunJSON(data []byte, uploaded map[string]int64) (*recording, error) {
	var m struct {
		Format         string          `json:"format"`
		Status         string          `json:"status"`
		StepsCompleted *int64          `json:"steps_completed"`
		Summary        json.RawMessage `json:"summary"`
		Error          json.RawMessage `json:"error"`
		Frames         *struct {
			Chunks []struct {
				File string `json:"file"`
			} `json:"chunks"`
		} `json:"frames"`
		Metrics *struct {
			File string `json:"file"`
		} `json:"metrics"`
		Logs *struct {
			File string `json:"file"`
		} `json:"logs"`
		LLM *struct {
			File string `json:"file"`
		} `json:"llm"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("run.json is not a JSON object: %v", err)
	}
	if !strings.HasPrefix(m.Format, "chaox-run/") {
		return nil, fmt.Errorf("run.json format %q is not chaox-run/<version>", m.Format)
	}
	switch m.Status {
	case models.StatusCompleted, models.StatusTimeLimit, models.StatusFailed:
	default:
		return nil, fmt.Errorf("run.json status %q is not completed, time_limit or failed", m.Status)
	}
	if m.StepsCompleted == nil || *m.StepsCompleted < 0 {
		return nil, fmt.Errorf("run.json steps_completed is missing or negative")
	}
	files := []string{}
	if m.Frames != nil {
		for _, c := range m.Frames.Chunks {
			files = append(files, c.File)
		}
	}
	if m.Metrics != nil && m.Metrics.File != "" {
		files = append(files, m.Metrics.File)
	}
	if m.Logs != nil && m.Logs.File != "" {
		files = append(files, m.Logs.File)
	}
	if m.LLM != nil && m.LLM.File != "" {
		files = append(files, m.LLM.File)
	}
	for _, f := range files {
		if _, ok := uploaded[f]; !ok && uploaded != nil {
			return nil, fmt.Errorf("run.json lists %q, which was not uploaded", f)
		}
	}
	return &recording{
		Status:         m.Status,
		StepsCompleted: *m.StepsCompleted,
		Summary:        jsonValue(m.Summary),
		Error:          jsonValue(m.Error),
	}, nil
}

// jsonValue drops absent and null values.
func jsonValue(raw json.RawMessage) json.RawMessage {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	return raw
}
