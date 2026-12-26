package executor

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// ProcessConfig configures the process executor.
type ProcessConfig struct {
	// MaxConcurrent tasks run at once; more wait in Pending. Default 1.
	MaxConcurrent int
	// MaxQueued tasks may wait for a slot; Submit returns ErrQueueFull
	// beyond that. Default 100.
	MaxQueued int
	// WorkDir is where per-task scratch directories are created. Default
	// os.TempDir(). Each directory is removed when its task ends.
	WorkDir string
	// PassEnv names the service environment variables copied into tasks.
	// Everything else in the service environment (notably CALLBACK_SECRET) is
	// withheld.
	PassEnv []string
	// Retention keeps finished task status queryable, like a Job's
	// ttlSecondsAfterFinished. Default 1h.
	Retention time.Duration
	// LogLimit is how many trailing bytes of output are kept. Default 256 KiB.
	LogLimit int
	// KillGrace is the wait between SIGTERM and SIGKILL. Default 10s.
	KillGrace time.Duration
	// Output receives a line-prefixed copy of task output (for example
	// os.Stderr, so it shows in container logs). Nil discards it.
	Output io.Writer
	// SecretWait is how long a task with a Secret may take to become
	// non-dumpable before its stdin is closed without it. Default 10s.
	SecretWait time.Duration
}

// Process runs tasks as subprocesses of the service.
type Process struct {
	cfg     ProcessConfig
	sem     chan struct{}
	ctx     context.Context
	stop    context.CancelFunc
	wg      sync.WaitGroup
	outMu   sync.Mutex
	environ func() []string
	now     func() time.Time
	// root is the work directory, held open from the start so removing a
	// workspace never resolves the work directory's path again.
	root *os.Root

	mu      sync.Mutex
	tasks   map[string]*procTask
	waiting int
}

type procTask struct {
	task Task
	logs *tailBuffer

	cancelOnce sync.Once
	cancelled  chan struct{}

	// guarded by Process.mu
	state     State
	reason    string
	message   string
	exitCode  *int
	created   time.Time
	started   *time.Time
	completed *time.Time
}

// NewProcess validates the configuration and returns a process executor.
func NewProcess(cfg ProcessConfig) (*Process, error) {
	if cfg.MaxConcurrent <= 0 {
		cfg.MaxConcurrent = 1
	}
	if cfg.MaxQueued <= 0 {
		cfg.MaxQueued = 100
	}
	if cfg.WorkDir == "" {
		cfg.WorkDir = os.TempDir()
	}
	if cfg.Retention <= 0 {
		cfg.Retention = time.Hour
	}
	if cfg.LogLimit <= 0 {
		cfg.LogLimit = 256 << 10
	}
	if cfg.KillGrace <= 0 {
		cfg.KillGrace = 10 * time.Second
	}
	if cfg.SecretWait <= 0 {
		cfg.SecretWait = 10 * time.Second
	}
	if err := os.MkdirAll(cfg.WorkDir, 0o700); err != nil {
		return nil, fmt.Errorf("process executor: work dir: %w", err)
	}
	root, err := os.OpenRoot(cfg.WorkDir)
	if err != nil {
		return nil, fmt.Errorf("process executor: work dir: %w", err)
	}
	ctx, stop := context.WithCancel(context.Background())
	p := &Process{
		cfg:     cfg,
		sem:     make(chan struct{}, cfg.MaxConcurrent),
		ctx:     ctx,
		stop:    stop,
		environ: os.Environ,
		now:     time.Now,
		tasks:   map[string]*procTask{},
		root:    root,
	}
	p.wg.Add(1)
	go p.janitor()
	return p, nil
}

// Kind implements Executor.
func (p *Process) Kind() string { return KindProcess }

// Submit implements Executor.
func (p *Process) Submit(_ context.Context, t Task) error {
	if err := validateTask(&t); err != nil {
		return err
	}
	if p.ctx.Err() != nil {
		return errors.New("process executor is closed")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.evictLocked()
	if _, ok := p.tasks[t.Name]; ok {
		return fmt.Errorf("%s: %w", t.Name, ErrAlreadyExists)
	}
	if p.waiting >= p.cfg.MaxQueued {
		return fmt.Errorf("%s: %w (%d waiting)", t.Name, ErrQueueFull, p.waiting)
	}
	pt := &procTask{
		task:      t,
		logs:      newTailBuffer(p.cfg.LogLimit),
		cancelled: make(chan struct{}),
		state:     StatePending,
		created:   p.now(),
	}
	p.tasks[t.Name] = pt
	p.waiting++
	p.wg.Add(1)
	go p.run(pt)
	return nil
}

// Status implements Executor.
func (p *Process) Status(_ context.Context, name string) (*Status, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.evictLocked()
	pt, ok := p.tasks[name]
	if !ok {
		return nil, fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	return pt.snapshot(), nil
}

// Cancel implements Executor.
func (p *Process) Cancel(_ context.Context, name string) error {
	p.mu.Lock()
	pt, ok := p.tasks[name]
	if ok {
		delete(p.tasks, name)
	}
	p.mu.Unlock()
	if !ok {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	pt.cancelOnce.Do(func() { close(pt.cancelled) })
	return nil
}

// Healthy implements Executor.
func (p *Process) Healthy(context.Context) error {
	if p.ctx.Err() != nil {
		return errors.New("process executor is closed")
	}
	return nil
}

// Close kills running tasks and waits for their cleanup.
func (p *Process) Close() error {
	p.stop()
	p.wg.Wait()
	// Every task has finished and removed its workspace by now.
	_ = p.root.Close()
	return nil
}

func (p *Process) run(pt *procTask) {
	defer p.wg.Done()

	// Wait for a slot.
	select {
	case p.sem <- struct{}{}:
	case <-pt.cancelled:
		p.finish(pt, StateFailed, ReasonCancelled, "cancelled before it started", nil, true)
		return
	case <-p.ctx.Done():
		p.finish(pt, StateFailed, ReasonCancelled, "executor shut down", nil, true)
		return
	}
	defer func() { <-p.sem }()

	p.mu.Lock()
	p.waiting--
	pt.state = StateRunning
	pt.started = timePtr(p.now())
	p.mu.Unlock()

	state, reason, message, code := p.execute(pt)
	p.finish(pt, state, reason, message, code, false)
}

func (p *Process) execute(pt *procTask) (State, string, string, *int) {
	t := pt.task
	dir, err := os.MkdirTemp(p.cfg.WorkDir, t.Name+"-")
	if err != nil {
		return StateFailed, ReasonError, "create workspace: " + err.Error(), nil
	}
	defer p.removeWorkspace(dir)
	// The workspace's own descriptor, taken before the task runs: whatever the
	// task later renames or replaces, the result file is read from here.
	ws, err := os.Open(dir)
	if err != nil {
		return StateFailed, ReasonError, "open workspace: " + err.Error(), nil
	}
	defer ws.Close()
	tmp := filepath.Join(dir, ".tmp")
	if err := os.Mkdir(tmp, 0o700); err != nil {
		return StateFailed, ReasonError, "create workspace: " + err.Error(), nil
	}
	resultFile := filepath.Join(dir, ".result")

	cmd := exec.Command(t.Command[0], t.Command[1:]...)
	cmd.Dir = dir
	cmd.Env = p.taskEnv(t, dir, tmp, resultFile)
	var out io.Writer = pt.logs
	if p.cfg.Output != nil {
		out = io.MultiWriter(pt.logs, &prefixWriter{dst: p.cfg.Output, mu: &p.outMu, prefix: "[" + t.Name + "] "})
	}
	cmd.Stdout = out
	cmd.Stderr = out
	// Children that keep stdout open must not block Wait forever.
	cmd.WaitDelay = p.cfg.KillGrace
	setProcessGroup(cmd)

	var secretPipe io.WriteCloser
	if len(t.Secret) > 0 {
		if secretPipe, err = cmd.StdinPipe(); err != nil {
			return StateFailed, ReasonError, "stdin: " + err.Error(), nil
		}
	}
	if err := cmd.Start(); err != nil {
		return StateFailed, ReasonError, "start: " + err.Error(), nil
	}
	if secretPipe != nil {
		go deliverSecret(cmd.Process.Pid, secretPipe, t.Secret, p.cfg.SecretWait)
	}
	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var timeout <-chan time.Time
	if t.Timeout > 0 {
		timer := time.NewTimer(t.Timeout)
		defer timer.Stop()
		timeout = timer.C
	}

	var reason string
	select {
	case err = <-waitCh:
	case <-timeout:
		reason = ReasonDeadlineExceeded
		err = p.kill(cmd, waitCh)
	case <-pt.cancelled:
		reason = ReasonCancelled
		err = p.kill(cmd, waitCh)
	case <-p.ctx.Done():
		reason = ReasonCancelled
		err = p.kill(cmd, waitCh)
	}
	// Reap anything the task left running in its process group.
	killGroup(cmd, true)

	message := readResultAt(ws, filepath.Base(resultFile), resultLimit)
	code := exitCode(err)
	switch {
	case reason == ReasonDeadlineExceeded:
		return StateFailed, reason, firstNonEmpty(message, fmt.Sprintf("exceeded the time limit of %s", t.Timeout)), code
	case reason != "":
		return StateFailed, reason, firstNonEmpty(message, "cancelled"), code
	case err == nil:
		return StateSucceeded, "", "", code
	default:
		// Like Kubernetes' FallbackToLogsOnError termination message policy.
		return StateFailed, ReasonError, firstNonEmpty(message, logTail(pt.logs.String(), 80, 2048)), code
	}
}

// deliverSecret writes secret to the task's stdin once the process is
// non-dumpable (Linux), then closes it. A process that stays dumpable gets
// nothing: whatever it is, it isn't the program that protects the secret.
func deliverSecret(pid int, stdin io.WriteCloser, secret []byte, wait time.Duration) {
	defer stdin.Close()
	if waitNonDumpable(pid, wait) {
		_, _ = stdin.Write(secret)
	}
}

// logTail returns at most maxLines lines and maxBytes bytes from the end of s.
func logTail(s string, maxLines, maxBytes int) string {
	s = strings.TrimRight(s, "\n")
	if len(s) > maxBytes {
		s = s[len(s)-maxBytes:]
	}
	lines := strings.Split(s, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}

// kill sends SIGTERM to the task's process group, then SIGKILL after the grace
// period, and returns the Wait result.
func (p *Process) kill(cmd *exec.Cmd, waitCh <-chan error) error {
	killGroup(cmd, false)
	select {
	case err := <-waitCh:
		return err
	case <-time.After(p.cfg.KillGrace):
	}
	killGroup(cmd, true)
	return <-waitCh
}

func (p *Process) finish(pt *procTask, state State, reason, message string, code *int, wasWaiting bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if wasWaiting {
		p.waiting--
	}
	pt.state = state
	pt.reason = reason
	pt.message = strings.TrimSpace(message)
	pt.exitCode = code
	pt.completed = timePtr(p.now())
}

// snapshot is called with Process.mu held.
func (pt *procTask) snapshot() *Status {
	return &Status{
		Name:        pt.task.Name,
		State:       pt.state,
		Reason:      pt.reason,
		Message:     pt.message,
		ExitCode:    pt.exitCode,
		Labels:      copyMap(pt.task.Labels),
		Annotations: copyMap(pt.task.Annotations),
		CreatedAt:   timePtr(pt.created),
		StartedAt:   pt.started,
		CompletedAt: pt.completed,
	}
}

func (p *Process) evictLocked() {
	cutoff := p.now().Add(-p.cfg.Retention)
	for name, pt := range p.tasks {
		if pt.completed != nil && pt.completed.Before(cutoff) {
			delete(p.tasks, name)
		}
	}
}

func (p *Process) janitor() {
	defer p.wg.Done()
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-tick.C:
			p.mu.Lock()
			p.evictLocked()
			p.mu.Unlock()
		}
	}
}

func (p *Process) taskEnv(t Task, dir, tmp, resultFile string) []string {
	env := map[string]string{}
	for _, kv := range p.environ() {
		k, v, ok := strings.Cut(kv, "=")
		if ok && slices.Contains(p.cfg.PassEnv, k) {
			env[k] = v
		}
	}
	for _, e := range t.Env {
		env[e.Name] = e.Value
	}
	env["WORKSPACE"] = dir
	env["HOME"] = dir
	env["TMPDIR"] = tmp
	env["RESULT_FILE"] = resultFile
	out := make([]string, 0, len(env))
	for _, e := range EnvFromMap(env) {
		out = append(out, e.Name+"="+e.Value)
	}
	return out
}

// resultLimit bounds what is read of a task's result file.
const resultLimit = 4096

// removeWorkspace deletes a task's workspace through the work directory's
// root held since NewProcess, so a task that replaced its workspace or the
// work directory with a link can't point the removal elsewhere.
func (p *Process) removeWorkspace(dir string) {
	name := filepath.Base(dir)
	if p.root.RemoveAll(name) == nil {
		return
	}
	// A task may leave directories it can't write to (its data files are
	// read-only, C16; or its own doing), whose entries RemoveAll can't
	// unlink: make every directory writable and try again.
	p.makeWritable(name, 0)
	_ = p.root.RemoveAll(name)
}

// makeWritable gives the owner rwx on name and every directory below it,
// through the root, never following a symbolic link.
func (p *Process) makeWritable(name string, depth int) {
	if depth > 128 {
		return
	}
	if info, err := p.root.Lstat(name); err != nil || !info.IsDir() {
		return
	}
	_ = p.root.Chmod(name, 0o700)
	f, err := p.root.Open(name)
	if err != nil {
		return
	}
	entries, _ := f.ReadDir(-1)
	_ = f.Close()
	for _, e := range entries {
		if e.IsDir() {
			p.makeWritable(filepath.Join(name, e.Name()), depth+1)
		}
	}
}

func exitCode(err error) *int {
	if err == nil {
		c := 0
		return &c
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		c := ee.ExitCode()
		if c == -1 {
			c = 128 + signalNumber(ee)
		}
		return &c
	}
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// tailBuffer keeps the last limit bytes written to it.
type tailBuffer struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func newTailBuffer(limit int) *tailBuffer { return &tailBuffer{limit: limit} }

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	if len(b.buf) > 2*b.limit {
		b.buf = append([]byte(nil), b.buf[len(b.buf)-b.limit:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.buf) > b.limit {
		return string(b.buf[len(b.buf)-b.limit:])
	}
	return string(b.buf)
}

// prefixWriter writes complete lines to dst, each with a prefix.
type prefixWriter struct {
	dst     io.Writer
	mu      *sync.Mutex
	prefix  string
	partial []byte
}

func (w *prefixWriter) Write(p []byte) (int, error) {
	data := append(w.partial, p...)
	var out bytes.Buffer
	for {
		i := bytes.IndexByte(data, '\n')
		if i < 0 {
			break
		}
		out.WriteString(w.prefix)
		out.Write(data[:i+1])
		data = data[i+1:]
	}
	w.partial = append([]byte(nil), data...)
	if len(w.partial) > 64<<10 { // flush very long lines
		out.WriteString(w.prefix)
		out.Write(w.partial)
		out.WriteByte('\n')
		w.partial = nil
	}
	if out.Len() > 0 {
		w.mu.Lock()
		_, _ = w.dst.Write(out.Bytes())
		w.mu.Unlock()
	}
	return len(p), nil
}
