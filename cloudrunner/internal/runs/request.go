package runs

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/objstore"
)

// Input limits. MaxSourceBytes is the one limit for simulation source across
// Chaox (the API refuses larger source when it is saved).
const (
	MaxSourceBytes  = 256 << 10
	maxParamsBytes  = 64 << 10
	maxChangesBytes = 256 << 10
	maxSteps        = 1_000_000_000
	maxFrames       = 100_000
	maxSeed         = 1<<32 - 1
	// Smallest resources a task gets: a Python process with numpy needs about
	// 60 MB before any user code runs.
	minMemoryMB      = 128
	minCPUMillicores = 100
	// SimFilename is the name the source runs under (C1's filename).
	SimFilename = "sim.py"
)

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Data files (C16). Go's $ ends the text (no trailing line feed). The key
// names one object of one simulation's data, so a request can't point a run
// at anything else in the bucket (other runs' recordings, sweeps' results).
var (
	dataNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)
	dataKeyPattern  = regexp.MustCompile(`^simulations/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/data/([0-9a-f]{64})$`)
	sha256Pattern   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// ValidDataName is the C16 name rule: 1 to 100 letters, digits, '.', '_' and
// '-', starting with a letter or digit and not ending in '.'.
func ValidDataName(name string) bool {
	return dataNamePattern.MatchString(name) && !strings.HasSuffix(name, ".")
}

// dataRef is where a task's data file is, and what it must be.
type dataRef struct {
	uri    objstore.URI
	size   int64
	sha256 string
}

// prepareData validates a request's data files: at most MAX_DATA_FILES and
// MAX_DATA_BYTES, each name valid and once, each key a data object whose name
// is the file's sha256. It returns where each one is, and the list the worker
// gets (without keys).
func (m *Manager) prepareData(files []models.DataFile) (map[string]dataRef, []models.WorkerDataFile, error) {
	if len(files) == 0 {
		return nil, nil, nil
	}
	if len(files) > m.cfg.MaxDataFiles {
		return nil, nil, badRequest("data has %d files; at most %d", len(files), m.cfg.MaxDataFiles)
	}
	refs := make(map[string]dataRef, len(files))
	list := make([]models.WorkerDataFile, 0, len(files))
	var total int64
	for _, f := range files {
		if !ValidDataName(f.Name) {
			return nil, nil, badRequest("data: %q is not a valid data file name", f.Name)
		}
		if _, dup := refs[f.Name]; dup {
			return nil, nil, badRequest("data: %q is listed twice", f.Name)
		}
		if f.Size < 0 || f.Size > m.cfg.MaxDataBytes {
			return nil, nil, badRequest("data: %q has a size of %d; the total may be at most %d", f.Name, f.Size, m.cfg.MaxDataBytes)
		}
		if total += f.Size; total > m.cfg.MaxDataBytes {
			return nil, nil, badRequest("data: the files have more than %d bytes together", m.cfg.MaxDataBytes)
		}
		if !sha256Pattern.MatchString(f.Sha256) {
			return nil, nil, badRequest("data: the sha256 of %q must be 64 lowercase hex digits", f.Name)
		}
		match := dataKeyPattern.FindStringSubmatch(f.Key)
		if match == nil || match[1] != f.Sha256 {
			return nil, nil, badRequest("data: the key of %q must be simulations/<uuid>/data/<its sha256>", f.Name)
		}
		u, err := m.cfg.Storage.URI("", f.Key)
		if err != nil {
			return nil, nil, badRequest("data: %v", err)
		}
		refs[f.Name] = dataRef{uri: u, size: f.Size, sha256: f.Sha256}
		list = append(list, models.WorkerDataFile{Name: f.Name, Size: f.Size, Sha256: f.Sha256})
	}
	return refs, list, nil
}

// RequestError is a client error (HTTP 400).
type RequestError struct{ Msg string }

func (e *RequestError) Error() string { return e.Msg }

func badRequest(format string, args ...any) error {
	return &RequestError{Msg: fmt.Sprintf(format, args...)}
}

// TaskName returns the task (and Job) name of a run or check: "run-" or
// "check-" plus the lowercase UUID. ok is false for ids that aren't UUIDs.
func TaskName(kind, id string) (name string, ok bool) {
	if len(id) != 36 || !uuidPattern.MatchString(id) {
		return "", false
	}
	prefix := "run-"
	if kind == config.KindCheck {
		prefix = "check-"
	}
	return prefix + strings.ToLower(id), true
}

// checkSource validates source, params and seed, shared by checks and runs.
func checkSource(source string, params json.RawMessage, seed *int64) (json.RawMessage, error) {
	if strings.TrimSpace(source) == "" {
		return nil, badRequest("source is required")
	}
	if len(source) > MaxSourceBytes {
		return nil, badRequest("source is %d bytes; the limit is %d", len(source), MaxSourceBytes)
	}
	if !utf8.ValidString(source) {
		return nil, badRequest("source must be UTF-8")
	}
	params = bytes.TrimSpace(params)
	if len(params) == 0 || bytes.Equal(params, []byte("null")) {
		params = nil
	} else {
		if len(params) > maxParamsBytes {
			return nil, badRequest("params is larger than %d bytes", maxParamsBytes)
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(params, &obj); err != nil {
			return nil, badRequest("params must be a JSON object of parameter names to values")
		}
	}
	if seed != nil && (*seed < 0 || *seed > maxSeed) {
		return nil, badRequest("seed must be between 0 and %d", int64(maxSeed))
	}
	return params, nil
}

// checkChanges validates the shape of a run's changes: a JSON list. What each
// one may change is chaox's to say, as for the params.
func checkChanges(changes json.RawMessage) (json.RawMessage, error) {
	changes = bytes.TrimSpace(changes)
	if len(changes) == 0 || bytes.Equal(changes, []byte("null")) {
		return nil, nil
	}
	if len(changes) > maxChangesBytes {
		return nil, badRequest("changes is larger than %d bytes", maxChangesBytes)
	}
	var list []map[string]json.RawMessage
	if err := json.Unmarshal(changes, &list); err != nil {
		return nil, badRequest("changes must be a JSON list of objects with a step and params")
	}
	return changes, nil
}

// limited returns the request's value within [lowest, highest], or highest when
// the request asks for none (0). highest wins over lowest.
func limited(requested, highest, lowest int) int {
	if requested <= 0 {
		return highest
	}
	return min(max(requested, lowest), highest)
}

// preparedRun is a validated run request with its derived values.
type preparedRun struct {
	req      models.RunRequest
	name     string
	output   objstore.URI
	callback string
	input    models.WorkerInput
	limits   config.Limits
	data     map[string]dataRef
}

// prepareRun validates a run request, applies the kind's limits and resolves
// the output and callback.
func (m *Manager) prepareRun(req models.RunRequest) (*preparedRun, error) {
	name, ok := TaskName(config.KindQuick, req.RunID)
	if !ok {
		return nil, badRequest("runId must be a UUID")
	}
	if req.Kind != config.KindQuick && req.Kind != config.KindBatch {
		return nil, badRequest("kind must be quick or batch")
	}
	params, err := checkSource(req.Source, req.Params, req.Seed)
	if err != nil {
		return nil, err
	}
	changes, err := checkChanges(req.Changes)
	if err != nil {
		return nil, err
	}
	if req.Steps != nil && (*req.Steps < 1 || *req.Steps > maxSteps) {
		return nil, badRequest("steps must be between 1 and %d", maxSteps)
	}
	if req.Dt != nil && (!(*req.Dt > 0) || math.IsInf(*req.Dt, 0)) {
		return nil, badRequest("dt must be a positive number")
	}
	if req.RecordEvery != nil && (*req.RecordEvery < 1 || *req.RecordEvery > maxSteps) {
		return nil, badRequest("recordEvery must be between 1 and %d", maxSteps)
	}
	if req.MaxFrames != nil && (*req.MaxFrames < 1 || *req.MaxFrames > maxFrames) {
		return nil, badRequest("maxFrames must be between 1 and %d", maxFrames)
	}
	if req.TimeLimitSeconds != nil && (!(*req.TimeLimitSeconds > 0) || math.IsInf(*req.TimeLimitSeconds, 0)) {
		return nil, badRequest("timeLimitSeconds must be a positive number")
	}
	if req.CPUMillicores < 0 || req.MemoryMB < 0 {
		return nil, badRequest("cpuMillicores and memoryMb must not be negative")
	}
	data, dataList, err := m.prepareData(req.Data)
	if err != nil {
		return nil, err
	}

	// The kind's limits cap what the request asks for.
	max := m.cfg.Limits[req.Kind]
	lim := config.Limits{
		TimeLimit:     max.TimeLimit,
		MemoryMB:      limited(req.MemoryMB, max.MemoryMB, minMemoryMB),
		CPUMillicores: limited(req.CPUMillicores, max.CPUMillicores, minCPUMillicores),
	}
	if req.TimeLimitSeconds != nil {
		if d := time.Duration(math.Ceil(*req.TimeLimitSeconds)) * time.Second; d < lim.TimeLimit {
			lim.TimeLimit = d
		}
	}

	wantOutput := "runs/" + req.RunID
	if req.OutputPath == "" {
		req.OutputPath = wantOutput
	}
	req.OutputPath = strings.Trim(req.OutputPath, "/")
	if err := objstore.ValidateKeyPrefix(req.OutputPath); err != nil {
		return nil, badRequest("outputPath: %v", err)
	}
	if !strings.EqualFold(req.OutputPath, wantOutput) {
		return nil, badRequest("outputPath must be %q", wantOutput)
	}
	output, err := m.cfg.Storage.URI("", req.OutputPath)
	if err != nil {
		return nil, badRequest("%v", err)
	}
	cbURL := req.CallbackURL
	if cbURL == "" {
		cbURL = "/runs/" + req.RunID + "/callback"
	}
	if !strings.Contains(cbURL, "://") && !strings.HasPrefix(cbURL, "/") {
		cbURL = "/" + cbURL
	}
	cbURL, err = callback.ResolveURL(m.cfg.CallbackBaseURL, cbURL)
	if err != nil {
		return nil, badRequest("%v", err)
	}
	return &preparedRun{
		req:      req,
		name:     name,
		output:   output,
		callback: cbURL,
		limits:   lim,
		data:     data,
		input: models.WorkerInput{
			Kind:             req.Kind,
			ID:               req.RunID,
			Source:           req.Source,
			Filename:         SimFilename,
			Params:           params,
			Changes:          changes,
			Seed:             req.Seed,
			Steps:            req.Steps,
			Dt:               req.Dt,
			RecordEvery:      req.RecordEvery,
			MaxFrames:        req.MaxFrames,
			TimeLimitSeconds: lim.TimeLimit.Seconds(),
			MemoryMB:         lim.MemoryMB,
			CPUMillicores:    lim.CPUMillicores,
			MaxOutputBytes:   m.cfg.MaxOutputBytes,
			Data:             dataList,
		},
	}, nil
}

// prepareCheck validates a check request.
func (m *Manager) prepareCheck(req models.CheckRequest) (string, models.WorkerInput, map[string]dataRef, error) {
	name, ok := TaskName(config.KindCheck, req.CheckID)
	if !ok {
		return "", models.WorkerInput{}, nil, badRequest("checkId must be a UUID")
	}
	params, err := checkSource(req.Source, req.Params, req.Seed)
	if err != nil {
		return "", models.WorkerInput{}, nil, err
	}
	data, dataList, err := m.prepareData(req.Data)
	if err != nil {
		return "", models.WorkerInput{}, nil, err
	}
	lim := m.cfg.Limits[config.KindCheck]
	return name, models.WorkerInput{
		Kind:             config.KindCheck,
		ID:               req.CheckID,
		Source:           req.Source,
		Filename:         SimFilename,
		Params:           params,
		Seed:             req.Seed,
		Static:           req.Static,
		TimeLimitSeconds: lim.TimeLimit.Seconds(),
		MemoryMB:         lim.MemoryMB,
		CPUMillicores:    lim.CPUMillicores,
		Data:             dataList,
	}, data, nil
}
