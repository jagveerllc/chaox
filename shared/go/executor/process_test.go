package executor

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newTestProcess(t *testing.T, cfg ProcessConfig) *Process {
	t.Helper()
	if cfg.WorkDir == "" {
		cfg.WorkDir = t.TempDir()
	}
	if cfg.KillGrace == 0 {
		cfg.KillGrace = 500 * time.Millisecond
	}
	if cfg.PassEnv == nil {
		cfg.PassEnv = []string{"PATH"}
	}
	p, err := NewProcess(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p
}

func wait(t *testing.T, e Executor, name string) *Status {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for {
		s, err := e.Status(ctx, name)
		if err != nil {
			t.Fatalf("Status(%s): %v", name, err)
		}
		if s.Done() {
			return s
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s did not end: %+v", name, s)
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// sh is a task's command that runs a script.
func sh(script string) []string { return []string{"sh", "-c", script} }

func TestProcessSuccessForwardsOutputAndEnv(t *testing.T) {
	out := &output{}
	p := newTestProcess(t, ProcessConfig{Output: out})
	err := p.Submit(context.Background(), Task{
		Name:        "build-ok",
		Labels:      map[string]string{"build-id": "ok"},
		Annotations: map[string]string{"chaox/artifact-uri": "s3://b/runs/ok/run.json"},
		Env:         []EnvVar{{Name: "GREETING", Value: "hello"}},
		Command:     sh(`echo "$GREETING from $(basename "$WORKSPACE")"; test "$HOME" = "$WORKSPACE"; test -d "$TMPDIR"; test -n "$RESULT_FILE"`),
	})
	if err != nil {
		t.Fatal(err)
	}
	s := wait(t, p, "build-ok")
	if s.State != StateSucceeded || s.Reason != "" || s.ExitCode == nil || *s.ExitCode != 0 {
		t.Fatalf("status = %+v", s)
	}
	if s.Annotations["chaox/artifact-uri"] == "" || s.Labels["build-id"] != "ok" {
		t.Fatalf("metadata not kept: %+v", s)
	}
	if s.StartedAt == nil || s.CompletedAt == nil {
		t.Fatal("timestamps missing")
	}
	if !strings.Contains(out.String(), "[build-ok] hello from build-ok-") {
		t.Fatalf("service output = %q", out.String())
	}
}

func TestProcessFailureUsesResultFileThenLogTail(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{MaxConcurrent: 2})
	ctx := context.Background()
	_ = p.Submit(ctx, Task{Name: "with-result", Command: sh(`echo "download failed" > "$RESULT_FILE"; exit 3`)})
	_ = p.Submit(ctx, Task{Name: "without-result", Command: sh(`echo "error[E0425]: cannot find value"; exit 101`)})

	s := wait(t, p, "with-result")
	if s.State != StateFailed || s.Reason != ReasonError || s.Message != "download failed" || *s.ExitCode != 3 {
		t.Fatalf("with-result = %+v", s)
	}
	s = wait(t, p, "without-result")
	if s.State != StateFailed || !strings.Contains(s.Message, "cannot find value") || *s.ExitCode != 101 {
		t.Fatalf("without-result = %+v", s)
	}
}

func TestProcessTimeoutKillsProcessGroup(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{})
	marker := filepath.Join(t.TempDir(), "child-survived")
	// The child ignores nothing; it must be killed with its parent.
	script := `(sleep 3; touch "` + marker + `") & sleep 30`
	if err := p.Submit(context.Background(), Task{Name: "run-slow", Command: sh(script), Timeout: 300 * time.Millisecond}); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	s := wait(t, p, "run-slow")
	if s.State != StateFailed || s.Reason != ReasonDeadlineExceeded {
		t.Fatalf("status = %+v", s)
	}
	if !strings.Contains(s.Message, "time limit") {
		t.Fatalf("message = %q", s.Message)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("timeout took too long")
	}
	time.Sleep(3500 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("child process outlived the task")
	}
}

func TestProcessTimeoutHonoursScriptReason(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{})
	script := `trap 'echo "simulation exceeded max clock time" > "$RESULT_FILE"; exit 143' TERM; sleep 30 & wait`
	_ = p.Submit(context.Background(), Task{Name: "run-trap", Command: sh(script), Timeout: 300 * time.Millisecond})
	s := wait(t, p, "run-trap")
	if s.Reason != ReasonDeadlineExceeded || s.Message != "simulation exceeded max clock time" {
		t.Fatalf("status = %+v", s)
	}
}

func TestProcessCleansWorkspace(t *testing.T) {
	work := t.TempDir()
	p := newTestProcess(t, ProcessConfig{WorkDir: work})
	_ = p.Submit(context.Background(), Task{Name: "ok", Command: sh(`mkdir -p "$WORKSPACE/target" && echo x > "$WORKSPACE/target/f"`)})
	_ = p.Submit(context.Background(), Task{Name: "bad", Command: sh(`echo x > "$WORKSPACE/f"; exit 1`)})
	// Read-only files in read-only directories (a run's data files, C16), and a link out that mustn't be followed.
	outside := t.TempDir()
	_ = os.WriteFile(filepath.Join(outside, "keep"), []byte("x"), 0o600)
	_ = os.Chmod(outside, 0o750)
	_ = p.Submit(context.Background(), Task{Name: "locked", Command: sh(`mkdir -p "$WORKSPACE/data/deep" && echo x > "$WORKSPACE/data/deep/f" && ` +
		`echo y > "$WORKSPACE/data/a.csv" && chmod 444 "$WORKSPACE/data/a.csv" && chmod 555 "$WORKSPACE/data/deep" "$WORKSPACE/data" && ` +
		`ln -s "` + outside + `" "$WORKSPACE/link"`)})
	wait(t, p, "ok")
	wait(t, p, "bad")
	wait(t, p, "locked")
	entries, _ := os.ReadDir(work)
	if len(entries) != 0 {
		t.Fatalf("workspace not cleaned: %v", entries)
	}
	if info, err := os.Stat(outside); err != nil || info.Mode().Perm() != 0o750 {
		t.Fatalf("the link's target was changed: %v %v", info, err)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatalf("the link's target was removed: %v", err)
	}
}

func TestProcessWithholdsServiceSecrets(t *testing.T) {
	out := &output{}
	p := newTestProcess(t, ProcessConfig{Output: out, PassEnv: []string{"PATH", "LANG"}})
	p.environ = func() []string {
		return []string{"PATH=" + os.Getenv("PATH"), "CALLBACK_SECRET=topsecret", "LANG=de_DE", "RANDOM_VAR=1"}
	}
	_ = p.Submit(context.Background(), Task{Name: "env", Command: sh(`env`)})
	wait(t, p, "env")
	if got := out.String(); strings.Contains(got, "topsecret") || strings.Contains(got, "RANDOM_VAR") {
		t.Fatalf("service environment leaked into the task:\n%s", got)
	}
	if !strings.Contains(out.String(), "LANG=de_DE") {
		t.Fatal("a listed variable should pass through")
	}
}

func TestProcessConcurrencyLimitAndQueue(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{MaxConcurrent: 1, MaxQueued: 1})
	ctx := context.Background()
	release := filepath.Join(t.TempDir(), "release")
	if err := p.Submit(ctx, Task{Name: "first", Command: sh(`while [ ! -f "` + release + `" ]; do sleep 0.05; done`)}); err != nil {
		t.Fatal(err)
	}
	waitState(t, p, "first", StateRunning)
	if err := p.Submit(ctx, Task{Name: "second", Command: sh(`true`)}); err != nil {
		t.Fatal(err)
	}
	if s, _ := p.Status(ctx, "second"); s.State != StatePending {
		t.Fatalf("second should wait for a slot, got %s", s.State)
	}
	if err := p.Submit(ctx, Task{Name: "third", Command: sh(`true`)}); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("third: want ErrQueueFull, got %v", err)
	}
	if err := p.Submit(ctx, Task{Name: "first", Command: sh(`true`)}); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("duplicate: want ErrAlreadyExists, got %v", err)
	}
	_ = os.WriteFile(release, nil, 0o644)
	if s := wait(t, p, "second"); s.State != StateSucceeded {
		t.Fatalf("second = %+v", s)
	}
}

func TestProcessCancel(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{MaxConcurrent: 1})
	ctx := context.Background()
	_ = p.Submit(ctx, Task{Name: "running", Command: sh(`sleep 30`)})
	_ = p.Submit(ctx, Task{Name: "queued", Command: sh(`true`)})
	waitState(t, p, "running", StateRunning)

	if err := p.Cancel(ctx, "running"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Status(ctx, "running"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cancelled task should be forgotten, got %v", err)
	}
	if err := p.Cancel(ctx, "queued"); err != nil {
		t.Fatal(err)
	}
	if err := p.Cancel(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown: %v", err)
	}
}

func TestProcessRetention(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{Retention: time.Minute})
	_ = p.Submit(context.Background(), Task{Name: "old", Command: sh(`true`)})
	wait(t, p, "old")
	p.now = func() time.Time { return time.Now().Add(2 * time.Minute) }
	if _, err := p.Status(context.Background(), "old"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired task should be evicted, got %v", err)
	}
	// The name can be reused once the old record is gone.
	if err := p.Submit(context.Background(), Task{Name: "old", Command: sh(`true`)}); err != nil {
		t.Fatal(err)
	}
}

func TestProcessRejectsBadTasks(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{})
	for _, task := range []Task{
		{Name: "../escape", Command: sh("true")},
		{Name: "UPPER", Command: sh("true")},
		{Name: strings.Repeat("a", 64), Command: sh("true")},
		{Name: "ok"},
		{Name: "ok", Command: []string{""}},
		{Name: "ok", Command: sh("true"), Env: []EnvVar{{Name: "BAD-NAME", Value: "x"}}},
	} {
		if err := p.Submit(context.Background(), task); err == nil {
			t.Errorf("task %+v should be rejected", task)
		}
	}
}

func TestProcessCloseKillsRunningTasks(t *testing.T) {
	p, err := NewProcess(ProcessConfig{WorkDir: t.TempDir(), KillGrace: 200 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	_ = p.Submit(context.Background(), Task{Name: "forever", Command: sh(`sleep 60`)})
	waitState(t, p, "forever", StateRunning)
	start := time.Now()
	_ = p.Close()
	if time.Since(start) > 5*time.Second {
		t.Fatal("Close did not kill the task")
	}
	if p.Healthy(context.Background()) == nil {
		t.Fatal("closed executor must report unhealthy")
	}
}

func TestLogTail(t *testing.T) {
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "line"
	}
	got := logTail(strings.Join(lines, "\n")+"\n", 80, 2048)
	if strings.Count(got, "\n") != 79 {
		t.Fatalf("want 80 lines, got %d", strings.Count(got, "\n")+1)
	}
	if len(logTail(strings.Repeat("x", 5000), 80, 2048)) != 2048 {
		t.Fatal("byte limit not applied")
	}
}

func waitState(t *testing.T, e Executor, name string, want State) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if s, err := e.Status(context.Background(), name); err == nil && s.State == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s never reached %s", name, want)
}

// output collects what tasks print.
type output struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (o *output) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.Write(p)
}

func (o *output) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.String()
}

// A task's program is started directly: no shell reads its arguments.
func TestProcessRunsCommandsWithoutAShell(t *testing.T) {
	out := &output{}
	p := newTestProcess(t, ProcessConfig{Output: out})
	err := p.Submit(context.Background(), Task{
		Name:    "run-cmd",
		Env:     []EnvVar{{Name: "GREETING", Value: "hello; echo injected"}},
		Command: []string{"printenv", "GREETING"},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := wait(t, p, "run-cmd")
	if s.State != StateSucceeded || strings.TrimSpace(out.String()) != "[run-cmd] hello; echo injected" {
		t.Fatalf("status = %+v, output %q", s, out)
	}
	_ = p.Submit(context.Background(), Task{Name: "missing", Command: []string{"no-such-program-anywhere"}})
	if s := wait(t, p, "missing"); s.State != StateFailed || !strings.Contains(s.Message, "start") {
		t.Fatalf("a missing program = %+v", s)
	}
}

// A task can point its result file anywhere. The service must never read
// through a link: /proc/self/environ would resolve to the service itself.
func TestProcessResultFileNeverFollowsLinks(t *testing.T) {
	secret := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(secret, []byte("storage-key-do-not-leak"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CHAOX_TEST_SERVICE_ONLY", "service-env-do-not-leak")
	p := newTestProcess(t, ProcessConfig{MaxConcurrent: 2})
	ctx := context.Background()
	_ = p.Submit(ctx, Task{Name: "link-file", Command: sh(`ln -s "` + secret + `" "$RESULT_FILE"; echo task failed; exit 1`)})
	_ = p.Submit(ctx, Task{Name: "link-environ", Command: sh(`ln -s /proc/self/environ "$RESULT_FILE"; echo task failed; exit 1`)})
	for _, name := range []string{"link-file", "link-environ"} {
		s := wait(t, p, name)
		if s.State != StateFailed || s.Reason != ReasonError {
			t.Fatalf("%s: status = %+v", name, s)
		}
		if strings.Contains(s.Message, "do-not-leak") {
			t.Fatalf("%s: the result link was followed: %q", name, s.Message)
		}
		if !strings.Contains(s.Message, "task failed") {
			t.Fatalf("%s: message = %q, want the log tail", name, s.Message)
		}
	}
}

// A FIFO (or any non-regular file) as the result must not hang the service.
func TestProcessResultFileMustBeRegular(t *testing.T) {
	p := newTestProcess(t, ProcessConfig{MaxConcurrent: 2})
	ctx := context.Background()
	_ = p.Submit(ctx, Task{Name: "fifo", Command: sh(`mkfifo "$RESULT_FILE"; echo task failed; exit 1`)})
	_ = p.Submit(ctx, Task{Name: "dir", Command: sh(`mkdir "$RESULT_FILE"; echo task failed; exit 1`)})
	start := time.Now()
	for _, name := range []string{"fifo", "dir"} {
		s := wait(t, p, name)
		if s.State != StateFailed || !strings.Contains(s.Message, "task failed") {
			t.Fatalf("%s: status = %+v", name, s)
		}
	}
	if time.Since(start) > 10*time.Second {
		t.Fatal("reading the result blocked")
	}
}

// The result is bounded and read from the workspace the task started in,
// even when the task moves it away and leaves a link in its place.
func TestProcessResultFileReadFromTheOriginalWorkspace(t *testing.T) {
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, ".result"), []byte("from-outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "keep"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	p := newTestProcess(t, ProcessConfig{WorkDir: work})
	script := `head -c 10000 /dev/zero | tr '\0' r > "$RESULT_FILE"; cd /; ` +
		`mv "$WORKSPACE" "$WORKSPACE.moved"; ln -s "` + outside + `" "$WORKSPACE"; exit 1`
	_ = p.Submit(context.Background(), Task{Name: "swap", Command: sh(script)})
	s := wait(t, p, "swap")
	if strings.Contains(s.Message, "from-outside") || len(s.Message) != resultLimit || strings.Trim(s.Message, "r") != "" {
		t.Fatalf("message = %.80q (len %d)", s.Message, len(s.Message))
	}
	// Removal went through the held work directory: the link is gone, what it
	// pointed at is untouched.
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatalf("removal followed the link: %v", err)
	}
	entries, _ := os.ReadDir(work)
	for _, e := range entries {
		if e.Type()&os.ModeSymlink != 0 {
			t.Fatalf("link left behind: %s", e.Name())
		}
	}
}
