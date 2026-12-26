// Package runs starts checks and simulation runs through an executor, serves
// their workers (input, progress, uploads), and reports and calls back their
// status.
//
// Each task gets a one-time token. Its worker fetches the input once,
// streams progress, uploads the C4 files of its recording (written to
// object storage by the cloudrunner, never by the task) and finishes; the
// token stops working when the task ends. Task state lives in this process:
// tasks talk to the replica that started them (WORKER_URL is the pod's own
// address). The Job's annotations and the recording in object storage let
// any replica report a finished run after a restart.
package runs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/cloudrunner/internal/tokens"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/objstore"
)

// Job annotations: what any replica needs to report a run.
const (
	AnnotationID            = "chaox/id"
	AnnotationKind          = "chaox/kind"
	AnnotationOutputURI     = "chaox/output-uri"
	AnnotationCPUMillicores = "chaox/cpu-millicores"
	AnnotationMemoryMB      = "chaox/memory-mb"
	AnnotationTimeLimit     = "chaox/time-limit-seconds"
	LabelKind               = "chaox/kind"
)

// Worker environment variables. Only these reach a task from the cloudrunner.
const (
	EnvRunnerURL = "CHAOX_RUNNER_URL"
	EnvTask      = "CHAOX_TASK"
	EnvToken     = "CHAOX_TOKEN"
)

// Errors the API maps to status codes.
var (
	ErrNotFound      = errors.New("not found")                        // 404
	ErrExists        = errors.New("a task with this id exists")       // 409
	ErrTooManyChecks = errors.New("too many checks are running")      // 429
	ErrCheckTimeout  = errors.New("the check did not finish in time") // 504
	// ErrCheckNotStarted: the check's worker never started (no capacity for its
	// pod, a node still being added, an image that won't pull), so its code
	// never ran.
	ErrCheckNotStarted = errors.New("the check did not start in time")                // 503
	ErrDraining        = errors.New("the cloudrunner is shutting down")               // 503
	ErrUnauthorized    = errors.New("invalid or expired task token")                  // 401
	ErrConflict        = errors.New("the request conflicts with the task's progress") // 409
	ErrTooLarge        = errors.New("over the size limit")                            // 413
	ErrBadUpload       = errors.New("invalid upload")                                 // 400 or 422
)

// Store is the object storage the cloudrunner writes recordings to.
type Store interface {
	Put(ctx context.Context, u objstore.URI, r io.Reader, size int64, contentType string) error
	Get(ctx context.Context, u objstore.URI, w io.Writer) error
	DeletePrefix(ctx context.Context, u objstore.URI) (int, error)
}

// task is a check or run this replica started.
type task struct {
	name   string
	id     string
	kind   string
	limits config.Limits
	exec   executor.Executor

	// Checks only: gives their place back, once.
	freePlace func()

	// Runs only.
	output   objstore.URI
	callback string

	token        *tokens.Token
	input        []byte             // until the worker claims it
	data         map[string]dataRef // the data files its worker may fetch (C16)
	inputClaimed bool
	steps        int64
	startedAt    *time.Time

	used      int64
	uploading map[string]bool
	uploaded  map[string]int64
	recording *recording

	finish      *models.WorkerFinish
	checkResult json.RawMessage
	llmBusy     bool // an LLM batch is being answered
	canceled    bool
	// endedDuringCancel is the executor's end of a task that ended while a
	// cancel was in flight: if the cancel fails, the task ends with it.
	endedDuringCancel *executor.Status
	final             *models.RunStatus
	endStatus         *executor.Status // the executor's view of the end, if seen
	finalAt           time.Time

	wake        chan struct{} // closed by finish (and, for checks, the result)
	done        chan struct{} // closed when the task has ended
	claimed     chan struct{} // closed when the worker fetched the input
	runningSent bool          // the running callback went out
	wakeOnce    sync.Once
	claimOnce   sync.Once
	releaseOnce sync.Once
}

func (t *task) signal() { t.wakeOnce.Do(func() { close(t.wake) }) }

// Manager runs checks and simulation runs.
type Manager struct {
	cfg       *config.Config
	runExec   executor.Executor
	checkExec executor.Executor
	store     Store
	callback  *callback.Sender
	llm       LLMForwarder

	ctx context.Context
	wg  sync.WaitGroup
	now func() time.Time
	// PollInterval is how often a task's executor status is read;
	// FastPollInterval after its worker finished, to report it promptly.
	PollInterval     time.Duration
	FastPollInterval time.Duration

	uploads chan struct{} // upload slots

	// Places for checks: those that run code, and those that only read it,
	// which take a moment and never wait behind the others.
	checkSlots *checkSlots
	readSlots  *checkSlots
	checkTime  *checkTime

	mu       sync.Mutex
	tasks    map[string]*task
	active   int
	draining bool
}

// NewManager wires a manager. runExec runs quick and batch runs, checkExec
// checks (the same executor for Kubernetes; a separate process pool, so
// checks never wait behind long runs). ctx bounds background work.
func NewManager(ctx context.Context, cfg *config.Config, runExec, checkExec executor.Executor, store Store, sender *callback.Sender) *Manager {
	m := &Manager{
		cfg: cfg, runExec: runExec, checkExec: checkExec, store: store, callback: sender,
		ctx: ctx, now: time.Now, tasks: map[string]*task{}, uploads: make(chan struct{}, cfg.MaxConcurrentUploads),
		PollInterval: 5 * time.Second, FastPollInterval: 250 * time.Millisecond,
		llm:        NewHTTPLLMForwarder(cfg.CallbackBaseURL, cfg.CallbackSecret),
		checkSlots: newCheckSlots(cfg.MaxConcurrentChecks), readSlots: newCheckSlots(cfg.MaxConcurrentChecks),
		checkTime: newCheckTime(cfg.CheckTimePerHour),
	}
	if runExec != nil && runExec.Kind() == executor.KindProcess {
		m.PollInterval = 250 * time.Millisecond
	}
	m.wg.Add(1)
	go m.janitor()
	return m
}

// queueTimeout is how long a Job may wait for a place. The API ends a run that
// waits for more than 30 minutes, so this only stops what the API forgot.
const queueTimeout = 40 * time.Minute

// deadline is how long a task may take once a node has it: start-up, its time
// limit, then the token's grace for uploading. Its pod (or process) is stopped
// after it.
func (m *Manager) deadline(l config.Limits) time.Duration {
	return m.cfg.StartAllowance + l.TimeLimit + m.cfg.TokenTTL
}

// newTask registers a task (refusing duplicates) and builds its executor
// task. The token is in the task's environment only.
func (m *Manager) newTask(name, id, kind string, l config.Limits, exec executor.Executor, input models.WorkerInput, data map[string]dataRef) (*task, executor.Task, error) {
	if exec.Kind() == executor.KindProcess {
		input.LimitMemory = true
	}
	payload, err := json.Marshal(input)
	if err != nil {
		return nil, executor.Task{}, err
	}
	// A task may wait longer than it runs. Its token's time starts when its
	// worker fetches the input, as the executor's timeout does with its start.
	secret, tok, err := tokens.New()
	if err != nil {
		return nil, executor.Task{}, err
	}
	t := &task{
		name: name, id: id, kind: kind, limits: l, exec: exec, token: tok, input: payload, data: data,
		uploading: map[string]bool{}, uploaded: map[string]int64{},
		wake: make(chan struct{}), done: make(chan struct{}), claimed: make(chan struct{}),
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.draining {
		return nil, executor.Task{}, ErrDraining
	}
	if _, ok := m.tasks[name]; ok {
		return nil, executor.Task{}, ErrExists
	}
	m.tasks[name] = t
	m.active++

	et := executor.Task{
		Name: name,
		Labels: map[string]string{
			"app":       "chaox-cloudrunner",
			"component": "run-job",
			LabelKind:   kind,
		},
		Annotations: map[string]string{
			AnnotationID:            id,
			AnnotationKind:          kind,
			AnnotationCPUMillicores: strconv.Itoa(l.CPUMillicores),
			AnnotationMemoryMB:      strconv.Itoa(l.MemoryMB),
			AnnotationTimeLimit:     strconv.Itoa(int(l.TimeLimit / time.Second)),
		},
		Env: executor.EnvFromMap(map[string]string{
			EnvRunnerURL: m.cfg.WorkerURL,
			EnvTask:      name,
		}),
		Command:      append([]string(nil), m.cfg.WorkerCommand...),
		Timeout:      m.deadline(l),
		QueueTimeout: queueTimeout,
		Resources: executor.Resources{
			CPURequest:    fmt.Sprintf("%dm", (l.CPUMillicores+1)/2),
			CPULimit:      fmt.Sprintf("%dm", l.CPUMillicores),
			MemoryRequest: fmt.Sprintf("%dMi", l.MemoryMB/2),
			MemoryLimit:   fmt.Sprintf("%dMi", l.MemoryMB),
		},
	}
	if exec.Kind() == executor.KindProcess {
		// Processes share this user: the token goes on stdin once the worker
		// is non-dumpable, never into an environment. That isn't a boundary
		// between runs (see executor.Task.Secret); process runs aren't
		// isolated from each other.
		et.Secret = []byte(secret + "\n")
	} else {
		// A pod is the task's own; its worker scrubs the variable and is
		// non-dumpable before the simulation starts.
		et.Env = append(et.Env, executor.EnvVar{Name: EnvToken, Value: secret})
	}
	return t, et, nil
}

// forget drops a task that never started.
func (m *Manager) forget(t *task) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.tasks[t.name] == t {
		delete(m.tasks, t.name)
	}
	m.releaseLocked(t)
}

// releaseLocked frees the task's concurrency slot, once.
func (m *Manager) releaseLocked(t *task) {
	t.releaseOnce.Do(func() {
		m.active--
		if t.freePlace != nil {
			t.freePlace()
		}
	})
}

// SubmitRun validates and starts a run.
func (m *Manager) SubmitRun(ctx context.Context, req models.RunRequest) (*models.RunAccepted, error) {
	p, err := m.prepareRun(req)
	if err != nil {
		return nil, err
	}
	t, et, err := m.newTask(p.name, req.RunID, req.Kind, p.limits, m.runExec, p.input, p.data)
	if err != nil {
		return nil, err
	}
	t.output, t.callback = p.output, p.callback
	et.Annotations[AnnotationOutputURI] = p.output.String()
	if err := m.runExec.Submit(ctx, et); err != nil {
		m.forget(t)
		if errors.Is(err, executor.ErrAlreadyExists) {
			return nil, ErrExists
		}
		return nil, err
	}
	log.Printf("run %s (%s) submitted: %s, %d MB, %dm CPU, output %s",
		req.RunID, req.Kind, p.limits.TimeLimit, p.limits.MemoryMB, p.limits.CPUMillicores, p.output)
	m.mu.Lock()
	canceled := t.canceled
	m.mu.Unlock()
	if canceled {
		// Cancelled while it was being submitted, when the executor may not have
		// known it yet: stop what was just started.
		if err := m.runExec.Cancel(context.WithoutCancel(ctx), t.name); err != nil && !errors.Is(err, executor.ErrNotFound) {
			slog.Warn("could not stop a run after its cancel", "run", req.RunID, "error", err)
		}
	}
	m.wg.Add(1)
	go m.watch(t)
	return &models.RunAccepted{RunID: req.RunID, Status: models.StatusQueued}, nil
}

// maxPlaceWait is how long a check may wait for a place (see checkSlots), at
// most half the time it has to start.
const maxPlaceWait = 30 * time.Second

// Check runs a check and returns its C5 result. It waits up to
// CheckStartTimeout for a place and for the check's worker to start (in
// Kubernetes: scheduling, maybe a new node, the image pull;
// ErrCheckNotStarted after), then up to CHECK_TIMEOUT_SECONDS for the result
// (ErrCheckTimeout): the time a check's code gets never depends on how long
// its pod waited for a node.
func (m *Manager) Check(ctx context.Context, req models.CheckRequest) (json.RawMessage, error) {
	name, input, data, err := m.prepareCheck(req)
	if err != nil {
		return nil, err
	}
	l := m.cfg.Limits[config.KindCheck]
	slots := m.readSlots
	if !req.Static {
		slots = m.checkSlots
		if err := m.checkTime.allow(req.PersonID, m.now()); err != nil {
			return nil, err
		}
	}
	startTimer := time.NewTimer(m.cfg.CheckStartTimeout)
	defer startTimer.Stop()
	if err := slots.take(ctx, req.PersonID, min(maxPlaceWait, m.cfg.CheckStartTimeout/2)); err != nil {
		return nil, err
	}
	t, et, err := m.newTask(name, req.CheckID, config.KindCheck, l, m.checkExec, input, data)
	if err != nil {
		slots.release(req.PersonID)
		return nil, err
	}
	m.mu.Lock()
	t.freePlace = func() { slots.release(req.PersonID) }
	m.mu.Unlock()
	checkTimer := time.NewTimer(m.cfg.CheckTimeout)
	checkTimer.Stop()
	defer checkTimer.Stop()
	if err := m.checkExec.Submit(ctx, et); err != nil {
		m.forget(t)
		if errors.Is(err, executor.ErrAlreadyExists) {
			return nil, ErrExists
		}
		if errors.Is(err, executor.ErrQueueFull) {
			return nil, ErrTooManyChecks
		}
		return nil, err
	}
	m.wg.Add(1)
	go m.watch(t)

	claimed, startC := t.claimed, startTimer.C
	var checkC <-chan time.Time
	var began time.Time
	defer func() {
		if !began.IsZero() && !req.Static {
			m.checkTime.spend(req.PersonID, m.now().Sub(began), m.now())
		}
	}()
	// The worker fetched its input: the check's own time starts.
	begin := func() {
		claimed, startC = nil, nil
		began = m.now()
		startTimer.Stop()
		checkTimer.Reset(m.cfg.CheckTimeout)
		checkC = checkTimer.C
	}
	for {
		select {
		case <-claimed:
			begin()
			continue
		case <-startC:
			select {
			case <-t.claimed: // it started as the allowance ran out
				begin()
				continue
			default:
			}
			m.stop(t, "the check did not start within "+m.cfg.CheckStartTimeout.String())
			return nil, ErrCheckNotStarted
		case <-checkC:
			m.stop(t, "the check did not finish within "+m.cfg.CheckTimeout.String()+" of starting")
			return nil, ErrCheckTimeout
		case <-t.wake:
		case <-t.done:
		case <-ctx.Done():
			m.stop(t, "the backend stopped waiting for the check")
			return nil, ctx.Err()
		}
		m.mu.Lock()
		result, finish, final := t.checkResult, t.finish, t.final
		m.mu.Unlock()
		switch {
		case result != nil:
			return result, nil
		case finish != nil:
			return m.failedCheck(req, l, finish, nil), nil
		case final != nil:
			m.mu.Lock()
			st := t.endStatus
			m.mu.Unlock()
			return m.failedCheck(req, l, nil, st), nil
		}
	}
}

// stop ends a task that is no longer wanted (a check nobody waits for).
func (m *Manager) stop(t *task, why string) {
	m.mu.Lock()
	if t.final != nil {
		m.mu.Unlock()
		return
	}
	t.canceled = true
	m.mu.Unlock()
	if err := t.exec.Cancel(context.Background(), t.name); err != nil && !errors.Is(err, executor.ErrNotFound) {
		slog.Warn("could not stop a task", "task", t.name, "why", why, "error", err)
	}
	m.mu.Lock()
	if t.final == nil {
		m.endLocked(t, m.canceledStatus(t), nil)
	}
	m.mu.Unlock()
	log.Printf("%s stopped: %s", t.name, why)
}

// Status reports a run; ErrNotFound for unknown runs.
func (m *Manager) Status(ctx context.Context, runID string) (*models.RunStatus, error) {
	name, ok := TaskName(config.KindQuick, runID)
	if !ok {
		return nil, ErrNotFound
	}
	m.mu.Lock()
	t := m.tasks[name]
	if t != nil {
		st := m.snapshotLocked(t)
		m.mu.Unlock()
		return st, nil
	}
	m.mu.Unlock()
	// Started by another replica, or before a restart: the Job and the
	// recording in object storage tell.
	st, err := m.runExec.Status(ctx, name)
	if errors.Is(err, executor.ErrNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return m.statusFromExecutor(ctx, runID, st)
}

// Cancel stops a run. No callback is sent for it. It returns the run's final
// status when this replica holds the run: canceled (with when it started and
// how long it ran, if it had started), or how it ended if it ended first; nil
// when only the executor knew it.
func (m *Manager) Cancel(ctx context.Context, runID string) (*models.RunStatus, error) {
	name, ok := TaskName(config.KindQuick, runID)
	if !ok {
		return nil, ErrNotFound
	}
	m.mu.Lock()
	t := m.tasks[name]
	if t != nil && t.final != nil {
		// Already ended (or cancelled): nothing left to stop.
		final := *t.final
		m.mu.Unlock()
		return &final, nil
	}
	if t != nil {
		t.canceled = true
	}
	m.mu.Unlock()

	err := m.runExec.Cancel(ctx, name)
	if errors.Is(err, executor.ErrNotFound) && t == nil {
		return nil, ErrNotFound
	}
	if err != nil && !errors.Is(err, executor.ErrNotFound) {
		if t != nil {
			var ended *models.RunStatus
			m.mu.Lock()
			if t.final == nil {
				t.canceled = false
				// It ended while we tried to stop it, and its watcher left the
				// end to us: report how it ended, as the watcher would have.
				if st := t.endedDuringCancel; st != nil {
					ended = m.finalStatusLocked(t, st)
					m.endLocked(t, ended, st)
				}
			}
			m.mu.Unlock()
			if ended != nil {
				m.wg.Add(1)
				go func() {
					defer m.wg.Done()
					m.afterEnd(t, ended)
				}()
			}
		}
		return nil, err
	}
	var final *models.RunStatus
	if t != nil {
		m.mu.Lock()
		if t.final == nil {
			m.endLocked(t, m.canceledStatus(t), nil)
		}
		final = m.snapshotLocked(t)
		m.mu.Unlock()
		m.cleanupOutput(t)
	}
	log.Printf("run %s cancelled", runID)
	return final, nil
}

// watch follows a task's executor status until it ends, then reports it.
func (m *Manager) watch(t *task) {
	defer m.wg.Done()
	interval := m.PollInterval
	timer := time.NewTimer(m.FastPollInterval)
	defer timer.Stop()
	wake, claimed := t.wake, t.claimed
	var fastUntil time.Time
	for {
		select {
		case <-m.ctx.Done():
			return // shutting down; the backend reconciles by polling
		case <-t.done:
			return // cancelled
		case <-claimed:
			claimed = nil
			m.callbackRunning(t)
			continue
		case <-wake:
			// The worker finished: its process ends in a moment.
			wake = nil
			fastUntil = m.now().Add(30 * time.Second)
			timer.Reset(m.FastPollInterval)
			continue
		case <-timer.C:
		}
		st, err := t.exec.Status(m.ctx, t.name)
		switch {
		case errors.Is(err, executor.ErrNotFound):
			now := m.now()
			st = &executor.Status{Name: t.name, State: executor.StateFailed, Reason: executor.ReasonDeleted, CompletedAt: &now}
		case err != nil:
			slog.Warn("status failed", "task", t.name, "error", err)
			timer.Reset(interval)
			continue
		}
		if st.Done() {
			m.complete(t, st)
			return
		}
		if st.State == executor.StateRunning && st.StartedAt != nil {
			m.mu.Lock()
			t.startedAt = st.StartedAt
			m.mu.Unlock()
			m.callbackRunning(t)
		}
		if m.now().Before(fastUntil) {
			timer.Reset(m.FastPollInterval)
		} else {
			timer.Reset(interval)
		}
	}
}

// complete records a task's end and sends a run's callback.
func (m *Manager) complete(t *task, st *executor.Status) {
	m.mu.Lock()
	if t.final != nil {
		m.mu.Unlock()
		return
	}
	if t.canceled {
		// A cancel is in flight: it ends the task, or, if it fails, ends it
		// with this status.
		t.endedDuringCancel = st
		m.mu.Unlock()
		return
	}
	status := m.finalStatusLocked(t, st)
	m.endLocked(t, status, st)
	m.mu.Unlock()
	m.afterEnd(t, status)
}

// afterEnd follows a task's end: a check's Job goes; a run without a
// recording loses its partial output, and the backend gets the callback.
func (m *Manager) afterEnd(t *task, status *models.RunStatus) {
	if t.kind == config.KindCheck {
		// Checks keep nothing; their Jobs go right away.
		if err := t.exec.Cancel(context.Background(), t.name); err != nil && !errors.Is(err, executor.ErrNotFound) {
			slog.Warn("could not delete a task", "task", t.name, "error", err)
		}
		return
	}
	if status.OutputURI == "" {
		m.cleanupOutput(t)
	}
	msg := ""
	if len(status.Error) > 0 {
		msg = " " + string(status.Error)
	}
	log.Printf("run %s ended: %s after %d steps%s", t.id, status.Status, status.StepsCompleted, msg)
	if err := m.callback.Send(m.ctx, t.callback, status); err != nil {
		slog.Warn("callback failed", "run", t.id, "error", err)
	}
}

// callbackRunning tells the backend, once, that a run is running. It is sent
// from the run's watcher, like the final callback, so the two never cross;
// one short attempt, as the backend's poller covers a lost one.
func (m *Manager) callbackRunning(t *task) {
	if t.kind == config.KindCheck {
		return
	}
	m.mu.Lock()
	if t.runningSent || t.final != nil || t.canceled {
		m.mu.Unlock()
		return
	}
	t.runningSent = true
	status := m.snapshotLocked(t)
	status.Status = models.StatusRunning
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(m.ctx, 10*time.Second)
	defer cancel()
	sender := *m.callback
	sender.Attempts = 1
	if err := sender.Send(ctx, t.callback, status); err != nil {
		slog.Warn("running callback failed; the backend's poller will see it", "run", t.id, "error", err)
	}
}

// endLocked makes a task final: its token stops working and waiters wake.
func (m *Manager) endLocked(t *task, status *models.RunStatus, st *executor.Status) {
	t.final = status
	t.endStatus = st
	t.finalAt = m.now()
	t.token.Revoke()
	t.input = nil
	m.releaseLocked(t)
	close(t.done)
	if t.kind == config.KindCheck {
		delete(m.tasks, t.name)
	}
}

// cleanupOutput removes what a run uploaded without committing a recording
// (it failed or was cancelled midway), so no partial recording is left.
func (m *Manager) cleanupOutput(t *task) {
	m.mu.Lock()
	n := len(t.uploaded) + len(t.uploading)
	committed := t.recording != nil
	m.mu.Unlock()
	if n == 0 || committed || t.output.Key == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	prefix := t.output
	prefix.Key += "/"
	if _, err := m.store.DeletePrefix(ctx, prefix); err != nil {
		slog.Warn("could not remove a run's partial output", "run", t.id, "error", err)
	}
}

// Drain stops accepting tasks; WaitIdle then waits for the running ones.
func (m *Manager) Drain() {
	m.mu.Lock()
	m.draining = true
	m.mu.Unlock()
}

// WaitIdle returns when no task is active, or when ctx ends.
func (m *Manager) WaitIdle(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		m.mu.Lock()
		active := m.active
		m.mu.Unlock()
		if active == 0 {
			return
		}
		select {
		case <-ctx.Done():
			slog.Warn("tasks still running at shutdown", "tasks", active)
			return
		case <-tick.C:
		}
	}
}

// Ready reports whether new tasks are accepted.
func (m *Manager) Ready() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.draining
}

// Wait blocks until background work has returned (after ctx ends).
func (m *Manager) Wait() { m.wg.Wait() }

// janitor forgets finished runs after JOB_TTL_SECONDS, like their Jobs.
func (m *Manager) janitor() {
	defer m.wg.Done()
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-m.ctx.Done():
			return
		case <-tick.C:
			m.evict()
		}
	}
}

func (m *Manager) evict() {
	m.checkTime.evict(m.now())
	retention := m.cfg.Executor.Process.Retention
	m.mu.Lock()
	defer m.mu.Unlock()
	cutoff := m.now().Add(-retention)
	for name, t := range m.tasks {
		if t.final != nil && t.finalAt.Before(cutoff) {
			delete(m.tasks, name)
		}
	}
}
