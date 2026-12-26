package runs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/objstore"
)

// DurationSeconds is how long an ended task ran, in whole seconds rounded up,
// by the executor's clock (the run container's own start and end): nil while
// it runs or when either time is unknown.
func DurationSeconds(started, completed *time.Time) *int {
	if started == nil || completed == nil {
		return nil
	}
	d := completed.Sub(*started)
	if d < 0 {
		d = 0
	}
	seconds := int(math.Ceil(d.Seconds()))
	return &seconds
}

// The phase of an error a run itself caused, which the backend charges like
// any run. Infrastructure ends (eviction under node pressure, the Job's
// deadline, a lost worker, a broken image) carry none.
const (
	// phaseLimit: a limit stopped the run's code: out of memory at its
	// container limit, a step past its time limit, a recording over the
	// output cap, more disk than it may use.
	phaseLimit = "limit"
	// phaseCode: the run's code ended its process without a usable
	// recording: it exited, killed itself or crashed, or removed or replaced
	// its recording, after the worker started it.
	phaseCode = "code"
)

// errorJSON is the error of a run that ended with status error, with the
// phase of an end the run caused ("" for the infrastructure's).
func errorJSON(message, phase string) json.RawMessage {
	v := map[string]string{"message": message}
	if phase != "" {
		v["phase"] = phase
	}
	b, _ := callback.Marshal(v)
	return b
}

// snapshotLocked is a task's status as this replica knows it.
func (m *Manager) snapshotLocked(t *task) *models.RunStatus {
	if t.final != nil {
		c := *t.final
		return &c
	}
	st := &models.RunStatus{
		RunID:          t.id,
		Status:         models.StatusQueued,
		StepsCompleted: t.steps,
		StartedAt:      t.startedAt,
		CPUMillicores:  t.limits.CPUMillicores,
	}
	if t.inputClaimed || t.startedAt != nil {
		st.Status = models.StatusRunning
	}
	return st
}

func (m *Manager) canceledStatus(t *task) *models.RunStatus {
	now := m.now()
	return &models.RunStatus{
		RunID:           t.id,
		Status:          models.StatusCanceled,
		StepsCompleted:  t.steps,
		StartedAt:       t.startedAt,
		CompletedAt:     &now,
		DurationSeconds: DurationSeconds(t.startedAt, &now),
		CPUMillicores:   t.limits.CPUMillicores,
	}
}

// finalStatusLocked decides how a run ended. A committed recording decides
// (completed, time_limit, failed); without one, the worker's finish explains
// a failure without a recording or a limit it enforced; without that, the
// executor's view (out of memory, deadline, eviction) is all there is.
func (m *Manager) finalStatusLocked(t *task, st *executor.Status) *models.RunStatus {
	started := st.StartedAt
	if started == nil {
		started = t.startedAt
	}
	status := &models.RunStatus{
		RunID:           t.id,
		StepsCompleted:  t.steps,
		StartedAt:       started,
		CompletedAt:     st.CompletedAt,
		DurationSeconds: DurationSeconds(started, st.CompletedAt),
		CPUMillicores:   t.limits.CPUMillicores,
	}
	if r := t.recording; r != nil {
		status.Status = r.Status
		status.StepsCompleted = r.StepsCompleted
		status.OutputURI = t.output.String()
		status.Summary = r.Summary
		status.Error = r.Error
		return status
	}
	status.Status = models.StatusError
	if f := t.finish; f != nil {
		if (f.ExitCode == 1 || f.ExitCode == 2) && len(f.Error) > 0 {
			// The simulation failed before it recorded anything: its code
			// didn't load or its parameters were refused.
			status.Status = models.StatusFailed
			status.Error = f.Error
			return status
		}
		msg, phase := finishMessage(f, st, t.limits, m.timeLimitGrace(t.limits))
		status.Error = errorJSON(msg, phase)
		return status
	}
	msg, phase := executorMessage(st, t.limits, m.deadline(t.limits))
	status.Error = errorJSON(msg, phase)
	return status
}

// timeLimitGrace is how long past its time limit the worker lets a step run
// before it kills the simulation (the worker uses the same rule).
func (m *Manager) timeLimitGrace(l config.Limits) time.Duration {
	g := l.TimeLimit / 10
	if g < 5*time.Second {
		g = 5 * time.Second
	}
	if g > time.Minute {
		g = time.Minute
	}
	return g
}

// finishMessage explains a worker's finish without a recording, with the
// phase of an end the run caused.
func finishMessage(f *models.WorkerFinish, st *executor.Status, l config.Limits, grace time.Duration) (string, string) {
	oom := st != nil && st.Reason == executor.ReasonOOMKilled
	switch {
	case oom:
		return fmt.Sprintf("The simulation ran out of memory (its limit is %d MB) and was stopped.", l.MemoryMB), phaseLimit
	case f.Reason == models.FinishTimeLimit:
		return fmt.Sprintf("A step or summary() was still running %s after the time limit of %s, so the simulation was stopped; nothing was recorded.",
			grace, l.TimeLimit), phaseLimit
	case f.Reason == models.FinishKilled && f.Signal == 9:
		return fmt.Sprintf("The simulation was killed (signal 9), most likely because it ran out of memory (its limit is %d MB).", l.MemoryMB), phaseLimit
	case f.Reason == models.FinishKilled:
		// Not the worker (it only kills a step past the time limit, as
		// time_limit) nor the platform (which stops the worker, never the
		// simulation alone): the simulation's code, or a library it called.
		return fmt.Sprintf("The simulation was killed by signal %d.", f.Signal), phaseCode
	case f.Reason == models.FinishOutputLimit:
		return "The recording is too large to keep (" + firstNonEmpty(f.Message, "over the output limit") +
			"); record fewer frames (recordEvery, maxFrames) or emit less.", phaseLimit
	case f.Reason == models.FinishExited:
		return "The run did not complete: " + firstNonEmpty(f.Message, fmt.Sprintf("the simulation exited (exit code %d)", f.ExitCode)) + ".", phaseCode
	case f.Message != "":
		return "The run did not complete: " + f.Message + ".", ""
	}
	return fmt.Sprintf("The run did not complete (exit code %d).", f.ExitCode), ""
}

// exitTerminated is how the worker ends when its pod is told to stop: a node that is upgraded, repaired or drained.
const exitTerminated = 143

// executorMessage explains a task that ended without its worker finishing,
// with the phase of an end the run caused.
func executorMessage(st *executor.Status, l config.Limits, deadline time.Duration) (string, string) {
	switch st.Reason {
	case executor.ReasonOOMKilled:
		return fmt.Sprintf("The run ran out of memory (its limit is %d MB) and was stopped.", l.MemoryMB), phaseLimit
	case executor.ReasonDeadlineExceeded:
		// The worker stops a run at its time limit (plus a grace) itself, so
		// this means it couldn't start, or upload, in time: not the run's doing.
		return fmt.Sprintf("The run did not finish within %s (its time limit of %s, plus start-up and upload time) and was stopped; it may not have been able to start in time.",
			deadline, l.TimeLimit), ""
	case executor.ReasonEvicted:
		if diskEviction(st.Message) {
			// Over its own disk limits (the workspace's sizeLimit, the
			// container's ephemeral storage): the run's doing.
			return "The run wrote more than its disk allows and was stopped (" + strings.TrimSuffix(st.Message, ".") + ").", phaseLimit
		}
		// Node pressure: not charged as the run's own limit.
		return "The run was evicted by Kubernetes: " + firstNonEmpty(st.Message, "the node ran short of resources"), ""
	case executor.ReasonDeleted:
		return "The run's Job was deleted before it finished.", ""
	case executor.ReasonCancelled:
		return "The run was stopped because the cloudrunner shut down.", ""
	}
	if st.ExitCode != nil && *st.ExitCode == exitTerminated {
		return "The machine the run was on was stopped, so nothing was recorded. It isn't the simulation's doing: run it again.", ""
	}
	msg := "The run ended without reporting a result"
	if st.ExitCode != nil {
		msg += fmt.Sprintf(" (exit code %d)", *st.ExitCode)
	}
	if st.Message != "" {
		msg += ": " + st.Message
	}
	return msg + ".", ""
}

// diskEviction reports whether a kubelet eviction message is for a pod over
// its own local storage limits ("Usage of EmptyDir volume ... exceeds the
// limit", "Container ... exceeded its local ephemeral storage limit", "Pod
// ephemeral local storage usage exceeds the total limit of containers"), not
// for node pressure ("The node was low on resource: ephemeral-storage."). The
// executor reports the kubelet's message, which the task can't write.
func diskEviction(msg string) bool {
	if strings.Contains(msg, "The node was low on resource") {
		return false
	}
	m := strings.ToLower(msg)
	return strings.Contains(m, "emptydir") || strings.Contains(m, "local ephemeral storage") ||
		strings.Contains(m, "ephemeral local storage")
}

// failedCheck is the C5 result of a check that couldn't produce one.
func (m *Manager) failedCheck(req models.CheckRequest, l config.Limits, f *models.WorkerFinish, st *executor.Status) json.RawMessage {
	var msg string
	switch {
	case st != nil && st.Reason == executor.ReasonOOMKilled,
		f != nil && f.Reason == models.FinishKilled && f.Signal == 9:
		msg = fmt.Sprintf("The check ran out of memory (its limit is %d MB) and was stopped.", l.MemoryMB)
	case f != nil && f.Reason == models.FinishTimeLimit,
		st != nil && st.Reason == executor.ReasonDeadlineExceeded:
		msg = fmt.Sprintf("The check took longer than %s (import, setup and one step) and was stopped.", l.TimeLimit)
	case f != nil && len(f.Error) > 0:
		var e struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(f.Error, &e)
		msg = firstNonEmpty(e.Message, "The check failed.")
	case f != nil:
		msg, _ = finishMessage(f, st, l, m.timeLimitGrace(l))
	default:
		msg, _ = executorMessage(st, l, m.deadline(l))
		msg = "The check could not run. " + msg
	}
	seed := int64(0)
	if req.Seed != nil {
		seed = *req.Seed
	}
	b, _ := json.Marshal(map[string]any{
		"ok":            false,
		"problems":      []map[string]any{{"severity": "error", "message": msg, "phase": "limit"}},
		"params":        []any{},
		"settings":      map[string]any{},
		"seed":          seed,
		"channels":      map[string]any{"order": []any{}, "items": map[string]any{}},
		"setup_seconds": nil,
		"step_seconds":  nil,
		"summary":       map[string]any{},
		"logs":          []any{},
	})
	return b
}

// statusFromExecutor reports a run this replica doesn't hold, from its Job's
// annotations and, once it has ended, the run.json in object storage.
func (m *Manager) statusFromExecutor(ctx context.Context, runID string, st *executor.Status) (*models.RunStatus, error) {
	cpu, _ := strconv.Atoi(st.Annotations[AnnotationCPUMillicores])
	status := &models.RunStatus{RunID: runID, Status: models.StatusQueued, StartedAt: st.StartedAt, CPUMillicores: cpu}
	if st.State == executor.StateRunning {
		status.Status = models.StatusRunning
	}
	if !st.Done() {
		return status, nil
	}
	status.CompletedAt = st.CompletedAt
	status.DurationSeconds = DurationSeconds(st.StartedAt, st.CompletedAt)
	memory, _ := strconv.Atoi(st.Annotations[AnnotationMemoryMB])
	seconds, _ := strconv.Atoi(st.Annotations[AnnotationTimeLimit])
	l := config.Limits{TimeLimit: time.Duration(seconds) * time.Second, MemoryMB: memory, CPUMillicores: cpu}

	if out, err := objstore.Parse(st.Annotations[AnnotationOutputURI]); err == nil {
		manifest := out
		manifest.Key += "/" + RunJSON
		var buf bytes.Buffer
		err := m.store.Get(ctx, manifest, &limitWriter{w: &buf, n: maxRunJSONBytes})
		switch {
		case err == nil:
			// Its files were checked when it was uploaded.
			if r, perr := parseRunJSON(buf.Bytes(), nil); perr == nil {
				status.Status, status.StepsCompleted = r.Status, r.StepsCompleted
				status.OutputURI, status.Summary, status.Error = out.String(), r.Summary, r.Error
				return status, nil
			}
		case !errors.Is(err, objstore.ErrNotFound):
			// A poll may be retried. A terminal status would discard the recording.
			return nil, fmt.Errorf("reading run manifest: %w", err)
		}
	}
	status.Status = models.StatusError
	msg, phase := executorMessage(st, l, m.deadline(l))
	status.Error = errorJSON(msg, phase)
	return status, nil
}

// limitWriter fails once more than n bytes were written.
type limitWriter struct {
	w io.Writer
	n int64
}

func (l *limitWriter) Write(p []byte) (int, error) {
	if int64(len(p)) > l.n {
		return 0, fmt.Errorf("%w: more than %d bytes", ErrTooLarge, maxRunJSONBytes)
	}
	l.n -= int64(len(p))
	return l.w.Write(p)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
