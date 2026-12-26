package runs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/objstore"
	"github.com/chaox/shared/requestauth"
)

const (
	runID   = "123E4567-E89B-12D3-A456-426614174000"
	runTask = "run-123e4567-e89b-12d3-a456-426614174000"
	checkID = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
)

// fakeExec is an executor whose task states the test sets.
type fakeExec struct {
	kind string
	mu   sync.Mutex
	subs map[string]executor.Task
	st   map[string]*executor.Status

	submitErr, cancelErr error
	cancelled            []string
	// cancelHook runs inside Cancel, before cancelErr is returned.
	cancelHook func()
	// submitHook runs inside Submit, before the task exists.
	submitHook func()
}

func newFakeExec(kind string) *fakeExec {
	return &fakeExec{kind: kind, subs: map[string]executor.Task{}, st: map[string]*executor.Status{}}
}

func (f *fakeExec) Kind() string { return f.kind }

func (f *fakeExec) Submit(_ context.Context, t executor.Task) error {
	if f.submitHook != nil {
		f.submitHook()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.submitErr != nil {
		return f.submitErr
	}
	if _, ok := f.st[t.Name]; ok {
		return executor.ErrAlreadyExists
	}
	f.subs[t.Name] = t
	now := time.Now()
	f.st[t.Name] = &executor.Status{Name: t.Name, State: executor.StatePending, Annotations: t.Annotations, CreatedAt: &now}
	return nil
}

func (f *fakeExec) Status(_ context.Context, name string) (*executor.Status, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.st[name]
	if !ok {
		return nil, executor.ErrNotFound
	}
	c := *s
	return &c, nil
}

func (f *fakeExec) Cancel(_ context.Context, name string) error {
	if f.cancelHook != nil {
		f.cancelHook()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.cancelErr != nil {
		return f.cancelErr
	}
	if _, ok := f.st[name]; !ok {
		return executor.ErrNotFound
	}
	delete(f.st, name)
	f.cancelled = append(f.cancelled, name)
	return nil
}

func (f *fakeExec) Healthy(context.Context) error { return nil }
func (f *fakeExec) Close() error                  { return nil }

// set changes a task's state, keeping its annotations.
func (f *fakeExec) set(name string, change func(*executor.Status)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := f.st[name]
	change(s)
}

func (f *fakeExec) cancelledTasks() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.cancelled...)
}

func (f *fakeExec) task(name string) executor.Task {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.subs[name]
}

// ended marks a task finished at the given times.
func ended(state executor.State, reason string, code int, started, completed time.Time) func(*executor.Status) {
	return func(s *executor.Status) {
		s.State, s.Reason, s.ExitCode, s.StartedAt, s.CompletedAt = state, reason, &code, &started, &completed
	}
}

type callbacks struct {
	mu   sync.Mutex
	got  []models.RunStatus
	bad  int
	srv  *httptest.Server
	path []string
}

func newCallbacks(t *testing.T) *callbacks {
	c := &callbacks{}
	c.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var st models.RunStatus
		_ = json.Unmarshal(body, &st)
		c.mu.Lock()
		defer c.mu.Unlock()
		c.got = append(c.got, st)
		c.path = append(c.path, r.URL.Path)
		if (&requestauth.Verifier{Secret: "shh"}).Check(r, body) != nil {
			c.bad++
		}
	}))
	t.Cleanup(c.srv.Close)
	return c
}

func (c *callbacks) wait(t *testing.T, n int) []models.RunStatus {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		if len(c.got) >= n {
			defer c.mu.Unlock()
			if c.bad > 0 {
				t.Errorf("%d callbacks had a bad signature", c.bad)
			}
			return append([]models.RunStatus(nil), c.got...)
		}
		c.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("expected %d callbacks", n)
	return nil
}

// final waits for a run's final callback and returns it; a running callback
// may come first, never after.
func (c *callbacks) final(t *testing.T) models.RunStatus {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		for i, st := range c.got {
			if models.Terminal(st.Status) {
				defer c.mu.Unlock()
				if c.bad > 0 {
					t.Errorf("%d callbacks had a bad signature", c.bad)
				}
				for _, before := range c.got[:i] {
					if before.Status != models.StatusRunning {
						t.Errorf("callback before the final one: %+v", before)
					}
				}
				if len(c.got) > i+1 {
					t.Errorf("callbacks after the final one: %+v", c.got[i+1:])
				}
				return st
			}
		}
		c.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("no final callback")
	return models.RunStatus{}
}

// terminalCount is the number of final callbacks.
func (c *callbacks) terminalCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, st := range c.got {
		if models.Terminal(st.Status) {
			n++
		}
	}
	return n
}

func (c *callbacks) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.got)
}

type harness struct {
	m     *Manager
	exec  *fakeExec
	mem   *objstore.MemoryStore
	store *objstore.Client
	cbs   *callbacks
	now   time.Time
}

func testConfig(t *testing.T, env map[string]string) *config.Config {
	t.Helper()
	base := map[string]string{
		"EXECUTOR": "kubernetes", "JOB_IMAGE": "ghcr.io/example/chaox-runtime:1", "POD_IP": "10.0.0.7",
		"STORAGE_PROVIDER": "s3", "STORAGE_BUCKET": "chaox", "S3_ENDPOINT": "http://minio:9000",
		"S3_ACCESS_KEY_ID": "k", "S3_SECRET_ACCESS_KEY": "s", "CALLBACK_SECRET": "shh",
		"RUN_MAX_OUTPUT_MB": "2",
	}
	for k, v := range env {
		base[k] = v
	}
	cfg, err := config.LoadFrom(func(k string) (string, bool) { v, ok := base[k]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func newHarness(t *testing.T, env map[string]string) *harness {
	t.Helper()
	cbs := newCallbacks(t)
	if env == nil {
		env = map[string]string{}
	}
	env["CALLBACK_BASE_URL"] = cbs.srv.URL + "/api"
	cfg := testConfig(t, env)
	exec := newFakeExec(cfg.Executor.Kind)
	mem := objstore.NewMemoryStore()
	store := objstore.NewWithFactories(cfg.Storage, map[string]objstore.Factory{objstore.SchemeS3: objstore.MemoryFactory(mem)})
	ctx, cancel := context.WithCancel(context.Background())
	m := NewManager(ctx, cfg, exec, exec, store, &callback.Sender{Secret: "shh", Attempts: 1})
	m.PollInterval, m.FastPollInterval = 5*time.Millisecond, 2*time.Millisecond
	t.Cleanup(func() { cancel(); m.Wait() })
	return &harness{m: m, exec: exec, mem: mem, store: store, cbs: cbs, now: time.Now()}
}

func ptr[T any](v T) *T { return &v }

func validRun() models.RunRequest {
	return models.RunRequest{
		RunID: runID, Kind: "quick", Source: "def setup(sim): pass\ndef step(sim, dt): pass\n",
		Params: json.RawMessage(`{"n": 300}`), Seed: ptr(int64(1)), Steps: ptr(int64(600)), Dt: ptr(0.1),
		MaxFrames: ptr(int64(2000)), TimeLimitSeconds: ptr(30.0), CPUMillicores: 500, MemoryMB: 768,
		OutputPath: "runs/" + runID, CallbackURL: "/runs/" + runID + "/callback",
	}
}

func envOf(task executor.Task) map[string]string {
	m := map[string]string{}
	for _, e := range task.Env {
		m[e.Name] = e.Value
	}
	return m
}

// submit starts the valid run and returns its token.
func (h *harness) submit(t *testing.T, req models.RunRequest) string {
	t.Helper()
	resp, err := h.m.SubmitRun(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Status != models.StatusQueued || resp.RunID != req.RunID {
		t.Fatalf("accepted = %+v", resp)
	}
	return taskToken(h.exec.task(runTask))
}

// taskToken is the token a task was given: in its environment (Kubernetes) or
// as its stdin secret (process executor).
func taskToken(task executor.Task) string {
	if t := envOf(task)[EnvToken]; t != "" {
		return t
	}
	return strings.TrimSpace(string(task.Secret))
}

func (h *harness) upload(token, path string, data []byte) error {
	return h.m.Upload(context.Background(), runTask, token, path, int64(len(data)), bytes.NewReader(data), nil)
}

func runJSON(status string, steps int, extra string) []byte {
	return []byte(`{"format":"chaox-run/1","status":"` + status + `","steps_completed":` + itoa(steps) +
		`,"summary":{"mean":1.5},"error":null,"frames":{"count":2,"chunks":[{"file":"frames/000000.cxf.gz"}]},` +
		`"metrics":{"file":"metrics.csv"},"logs":{"file":"logs.jsonl"}` + extra + `}`)
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

// record uploads a complete recording.
func (h *harness) record(t *testing.T, token, status string, steps int) {
	t.Helper()
	for path, data := range map[string]string{
		"sim.py": "x = 1\n", "metrics.csv": "step,t,name,value\n", "logs.jsonl": "", "frames/000000.cxf.gz": "gz",
	} {
		if err := h.upload(token, path, []byte(data)); err != nil {
			t.Fatalf("upload %s: %v", path, err)
		}
	}
	if err := h.upload(token, RunJSON, runJSON(status, steps, "")); err != nil {
		t.Fatalf("commit: %v", err)
	}
}

func (h *harness) status(t *testing.T) *models.RunStatus {
	t.Helper()
	st, err := h.m.Status(context.Background(), runID)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestMain(m *testing.M) {
	flag.Parse()
	if !testing.Verbose() {
		log.SetOutput(io.Discard)
	}
	os.Exit(m.Run())
}

func TestPrepareRunRefusesBadRequests(t *testing.T) {
	h := newHarness(t, nil)
	for name, change := range map[string]func(*models.RunRequest){
		"runId not a UUID":     func(r *models.RunRequest) { r.RunID = "../etc" },
		"unknown kind":         func(r *models.RunRequest) { r.Kind = "gpu" },
		"no source":            func(r *models.RunRequest) { r.Source = "  " },
		"source too large":     func(r *models.RunRequest) { r.Source = strings.Repeat("x", MaxSourceBytes+1) },
		"params not an object": func(r *models.RunRequest) { r.Params = json.RawMessage(`[1,2]`) },
		"changes not a list":   func(r *models.RunRequest) { r.Changes = json.RawMessage(`{"step": 1}`) },
		"changes of numbers":   func(r *models.RunRequest) { r.Changes = json.RawMessage(`[1]`) },
		"changes too large": func(r *models.RunRequest) {
			r.Changes = json.RawMessage(`[{"step": 1, "params": {"a": "` + strings.Repeat("x", maxChangesBytes) + `"}}]`)
		},
		"seed too large":         func(r *models.RunRequest) { r.Seed = ptr(int64(1) << 32) },
		"negative seed":          func(r *models.RunRequest) { r.Seed = ptr(int64(-1)) },
		"zero steps":             func(r *models.RunRequest) { r.Steps = ptr(int64(0)) },
		"negative dt":            func(r *models.RunRequest) { r.Dt = ptr(-0.1) },
		"zero recordEvery":       func(r *models.RunRequest) { r.RecordEvery = ptr(int64(0)) },
		"too many frames":        func(r *models.RunRequest) { r.MaxFrames = ptr(int64(maxFrames + 1)) },
		"zero time limit":        func(r *models.RunRequest) { r.TimeLimitSeconds = ptr(0.0) },
		"negative memory":        func(r *models.RunRequest) { r.MemoryMB = -1 },
		"another run's output":   func(r *models.RunRequest) { r.OutputPath = "runs/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d" },
		"output outside runs/":   func(r *models.RunRequest) { r.OutputPath = "builds/" + runID },
		"callback on other host": func(r *models.RunRequest) { r.CallbackURL = "https://attacker.example/cb" },
	} {
		req := validRun()
		change(&req)
		var reqErr *RequestError
		if _, err := h.m.SubmitRun(context.Background(), req); !errors.As(err, &reqErr) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if len(h.exec.subs) != 0 {
		t.Fatalf("refused requests started %d tasks", len(h.exec.subs))
	}
}

// The worker gets a run's changes as they came; chaox checks them. A null is none.
func TestChangesReachTheWorker(t *testing.T) {
	for given, want := range map[string]string{
		`[{"step": 120, "params": {"density": 0.6}}]`: `[{"step":120,"params":{"density":0.6}}]`,
		`null`: "",
	} {
		h := newHarness(t, nil)
		req := validRun()
		req.Changes = json.RawMessage(given)
		input, err := h.m.Input(runTask, h.submit(t, req))
		if err != nil {
			t.Fatal(err)
		}
		var in models.WorkerInput
		if err := json.Unmarshal(input, &in); err != nil || string(in.Changes) != want {
			t.Errorf("changes %s reached the worker as %s (%v)", given, in.Changes, err)
		}
	}
}

// The task gets the worker command (no shell), the worker's three variables
// and nothing else: no storage keys, no callback secret.
func TestRunTaskCarriesOnlyTheToken(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	task := h.exec.task(runTask)
	env := envOf(task)
	if len(env) != 3 || env[EnvRunnerURL] != "http://10.0.0.7:8081" || env[EnvTask] != runTask || !strings.HasPrefix(token, "cxr_") {
		t.Fatalf("env = %v", env)
	}
	if strings.Join(task.Command, " ") != "/opt/chaox/bin/python -I -m chaox_worker" {
		t.Fatalf("command = %v", task.Command)
	}
	if task.Labels["app"] != "chaox-cloudrunner" || task.Labels["component"] != "run-job" || task.Labels[LabelKind] != "quick" {
		t.Fatalf("labels = %v", task.Labels)
	}
	a := task.Annotations
	if a[AnnotationOutputURI] != "s3://chaox/runs/"+runID || a[AnnotationCPUMillicores] != "500" || a[AnnotationMemoryMB] != "768" ||
		a[AnnotationTimeLimit] != "30" || a[AnnotationID] != runID {
		t.Fatalf("annotations = %v", a)
	}
	r := task.Resources
	if r.CPULimit != "500m" || r.CPURequest != "250m" || r.MemoryLimit != "768Mi" || r.MemoryRequest != "384Mi" {
		t.Fatalf("resources = %+v", r)
	}
	// Start-up allowance + time limit + token TTL.
	if task.Timeout != 2*time.Minute+30*time.Second+5*time.Minute {
		t.Fatalf("timeout = %s", task.Timeout)
	}
	for _, v := range env {
		if strings.Contains(v, "shh") || v == "k" || v == "s" {
			t.Fatal("a secret reached the task")
		}
	}
}

func TestLimitsCapAndDefaultRequests(t *testing.T) {
	h := newHarness(t, nil)
	req := validRun()
	req.MemoryMB, req.CPUMillicores, req.TimeLimitSeconds = 64000, 0, ptr(9000.0)
	h.submit(t, req)
	input, err := h.m.Input(runTask, taskToken(h.exec.task(runTask)))
	if err != nil {
		t.Fatal(err)
	}
	var in models.WorkerInput
	_ = json.Unmarshal(input, &in)
	// Quick runs: 60 s, 1 GB, one core at most; the defaults when unasked.
	if in.TimeLimitSeconds != 60 || in.MemoryMB != 1024 || in.CPUMillicores != 1000 || in.Kind != "quick" ||
		in.Filename != "sim.py" || *in.Steps != 600 || string(in.Params) != `{"n":300}` || in.LimitMemory {
		t.Fatalf("input = %+v", in)
	}
	if st := h.status(t); st.CPUMillicores != 1000 || st.Status != models.StatusRunning {
		t.Fatalf("status = %+v", st)
	}

	h2 := newHarness(t, nil)
	req = validRun()
	req.Kind, req.MemoryMB, req.CPUMillicores, req.TimeLimitSeconds = "batch", 10, 20, nil
	h2.submit(t, req)
	a := h2.exec.task(runTask).Annotations
	// Batch: the kind's time limit, and at least 128 MB and 100 millicores.
	if a[AnnotationTimeLimit] != "3600" || a[AnnotationMemoryMB] != "128" || a[AnnotationCPUMillicores] != "100" {
		t.Fatalf("annotations = %v", a)
	}
}

func TestDuplicateRunsAreRefused(t *testing.T) {
	h := newHarness(t, nil)
	h.submit(t, validRun())
	if _, err := h.m.SubmitRun(context.Background(), validRun()); !errors.Is(err, ErrExists) {
		t.Fatalf("duplicate in memory: %v", err)
	}
	// Another replica (or this one before a restart) started it: the Job exists.
	h2 := newHarness(t, nil)
	h2.exec.st[runTask] = &executor.Status{Name: runTask}
	if _, err := h2.m.SubmitRun(context.Background(), validRun()); !errors.Is(err, ErrExists) {
		t.Fatalf("duplicate Job: %v", err)
	}
	if _, err := h2.m.Status(context.Background(), runID); err != nil {
		t.Fatalf("the existing Job's run must still be reported: %v", err)
	}
}

func TestTokenIsOneTimeAndScopedToItsTask(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	other := validRun()
	other.RunID, other.OutputPath, other.CallbackURL = checkID, "", ""
	otherResp, _ := h.m.SubmitRun(context.Background(), other)
	if otherResp == nil {
		t.Fatal("second run refused")
	}
	otherToken := taskToken(h.exec.task("run-" + checkID))

	if _, err := h.m.Input(runTask, otherToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("another task's token: %v", err)
	}
	if _, err := h.m.Input(runTask, ""); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("no token: %v", err)
	}
	if _, err := h.m.Input("run-unknown", token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("unknown task: %v", err)
	}
	// Before the input is claimed nothing else works.
	if err := h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 1}); !errors.Is(err, ErrConflict) {
		t.Fatalf("progress before input: %v", err)
	}
	if _, err := h.m.Input(runTask, token); err != nil {
		t.Fatal(err)
	}
	if _, err := h.m.Input(runTask, token); !errors.Is(err, ErrConflict) {
		t.Fatalf("second claim: %v", err)
	}
	if err := h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 42}); err != nil {
		t.Fatal(err)
	}
	if err := h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 7}); err != nil || h.status(t).StepsCompleted != 42 {
		t.Fatalf("progress only grows: %v %+v", err, h.status(t))
	}
	if err := h.m.Finish(runTask, token, models.WorkerFinish{ExitCode: 3, Reason: "internal"}); err != nil {
		t.Fatal(err)
	}
	// Finished: the token is dead.
	for name, err := range map[string]error{
		"progress": h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 50}),
		"upload":   h.upload(token, "sim.py", []byte("x")),
		"finish":   h.m.Finish(runTask, token, models.WorkerFinish{}),
	} {
		if !errors.Is(err, ErrUnauthorized) {
			t.Errorf("%s after finish: %v", name, err)
		}
	}
}

// A run may wait for longer than it takes: its token's time starts when its
// worker does.
func TestAWaitingRunKeepsItsToken(t *testing.T) {
	for _, kind := range []string{"kubernetes", "process"} {
		h := newHarness(t, map[string]string{"EXECUTOR": kind, "RUN_TOKEN_TTL_SECONDS": "10"})
		// The run's own goroutine reads the time too.
		var later atomic.Int64
		start := time.Now()
		h.m.now = func() time.Time { return start.Add(time.Duration(later.Load())) }
		token := h.submit(t, validRun())
		wait := 29 * time.Minute
		later.Store(int64(wait))
		if _, err := h.m.Input(runTask, token); err != nil {
			t.Fatalf("%s: after a long wait: %v", kind, err)
		}
		h.m.mu.Lock()
		deadline := h.m.deadline(h.m.tasks[runTask].limits)
		h.m.mu.Unlock()
		later.Store(int64(wait + deadline - time.Second))
		if err := h.upload(token, "sim.py", []byte("x")); err != nil {
			t.Fatalf("%s: before its deadline: %v", kind, err)
		}
		later.Store(int64(wait + deadline))
		if err := h.upload(token, "metrics.csv", []byte("x")); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("%s: after its deadline: %v", kind, err)
		}
	}
}

// A run that still waits for a node when it is cancelled never started, so
// the backend charges nothing for it.
func TestCancelWhileWaitingForANode(t *testing.T) {
	h := newHarness(t, nil)
	h.submit(t, validRun())
	time.Sleep(20 * time.Millisecond) // a few polls of the pending task
	got, err := h.m.Cancel(context.Background(), runID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != models.StatusCanceled || got.StartedAt != nil || got.DurationSeconds != nil {
		t.Fatalf("cancelled = %+v", got)
	}
	if h.cbs.count() != 0 {
		t.Fatalf("%d callbacks for a run that never ran", h.cbs.count())
	}
}

// A cancel that arrives before the executor knows the run still stops it.
func TestCancelDuringSubmitStopsTheTask(t *testing.T) {
	h := newHarness(t, nil)
	h.exec.submitHook = func() {
		if got, err := h.m.Cancel(context.Background(), runID); err != nil || got.Status != models.StatusCanceled {
			t.Errorf("cancel = %+v, %v", got, err)
		}
	}
	h.submit(t, validRun())
	if got := h.exec.cancelledTasks(); len(got) != 1 || got[0] != runTask {
		t.Fatalf("stopped tasks = %v", got)
	}
}

func TestUploadPathAllowlist(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	for _, path := range []string{
		"../runs/other/run.json", "/run.json", "run.json/../x", "other.txt", "frames/1.cxf.gz", "frames/0000001.cxf.gz",
		"frames/000001.cxf.gz.bak", "frames/sub/000001.cxf.gz", "frames/../../x", "input.json", "Run.json", "",
	} {
		if err := h.upload(token, path, []byte("x")); !errors.Is(err, ErrBadUpload) {
			t.Errorf("%q: %v", path, err)
		}
	}
	if len(h.mem.Keys()) != 0 {
		t.Fatalf("refused uploads were stored: %v", h.mem.Keys())
	}
	for _, path := range []string{"sim.py", "metrics.csv", "logs.jsonl", "frames/000000.cxf.gz", "frames/123456.cxf.gz"} {
		if err := h.upload(token, path, []byte("x")); err != nil {
			t.Errorf("%q: %v", path, err)
		}
	}
	if b, ok := h.mem.Bytes(objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/frames/123456.cxf.gz"}); !ok || string(b) != "x" {
		t.Fatalf("stored = %v", h.mem.Keys())
	}
	if err := h.upload(token, "sim.py", []byte("y")); !errors.Is(err, ErrAlreadyUploaded) {
		t.Fatalf("second upload: %v", err)
	}
}

func TestUploadSizeCaps(t *testing.T) {
	h := newHarness(t, nil) // RUN_MAX_OUTPUT_MB=2
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	if err := h.upload(token, "sim.py", make([]byte, maxSimPyBytes+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("sim.py over its cap: %v", err)
	}
	if err := h.upload(token, "frames/000000.cxf.gz", make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	if err := h.upload(token, "frames/000001.cxf.gz", make([]byte, 1<<20+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("over the run's budget: %v", err)
	}
	// A body shorter than its Content-Length is refused and its budget refunded.
	err := h.m.Upload(context.Background(), runTask, token, "metrics.csv", 1<<20, strings.NewReader("short"), nil)
	if !errors.Is(err, ErrBadUpload) {
		t.Fatalf("short body: %v", err)
	}
	if err := h.upload(token, "metrics.csv", make([]byte, 1<<20)); err != nil {
		t.Fatalf("after the refund: %v", err)
	}
	if err := h.m.Upload(context.Background(), runTask, token, "logs.jsonl", -1, strings.NewReader(""), nil); !errors.Is(err, ErrBadUpload) {
		t.Fatalf("no length: %v", err)
	}
}

func TestRunJSONCommitsTheRecording(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	for name, body := range map[string]string{
		"not JSON":        `{"format":`,
		"wrong format":    `{"format":"other","status":"completed","steps_completed":1}`,
		"running status":  `{"format":"chaox-run/1","status":"running","steps_completed":1}`,
		"no steps":        `{"format":"chaox-run/1","status":"completed"}`,
		"missing a chunk": string(runJSON("completed", 1, "")),
	} {
		if err := h.upload(token, RunJSON, []byte(body)); !errors.Is(err, ErrInvalidRecording) {
			t.Errorf("%s: %v", name, err)
		}
	}
	h.record(t, token, "completed", 600)
	if err := h.upload(token, "frames/000001.cxf.gz", []byte("late")); !errors.Is(err, ErrConflict) {
		t.Fatalf("upload after commit: %v", err)
	}
}

func TestCompletedRunCallsBack(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	started := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	h.exec.set(runTask, func(s *executor.Status) { s.State, s.StartedAt = executor.StateRunning, &started })
	_, _ = h.m.Input(runTask, token)
	h.record(t, token, "time_limit", 512)
	if err := h.m.Finish(runTask, token, models.WorkerFinish{ExitCode: 0}); err != nil {
		t.Fatal(err)
	}
	h.exec.set(runTask, ended(executor.StateSucceeded, "", 0, started, started.Add(4200*time.Millisecond)))
	got := h.cbs.final(t)
	if got.Status != models.StatusTimeLimit || got.StepsCompleted != 512 || got.OutputURI != "s3://chaox/runs/"+runID ||
		string(got.Summary) != `{"mean":1.5}` || got.Error != nil || *got.DurationSeconds != 5 || got.CPUMillicores != 500 ||
		!got.StartedAt.Equal(started) || got.RunID != runID {
		t.Fatalf("callback = %+v", got)
	}
	if h.cbs.path[0] != "/api/runs/"+runID+"/callback" {
		t.Fatalf("callback path = %s", h.cbs.path[0])
	}
	if st := h.status(t); st.Status != models.StatusTimeLimit || st.OutputURI == "" {
		t.Fatalf("status = %+v", st)
	}
}

// The backend hears when a run starts, once, before its end.
func TestRunningCallback(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	started := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	h.exec.set(runTask, func(s *executor.Status) { s.State, s.StartedAt = executor.StateRunning, &started })
	_, _ = h.m.Input(runTask, token)
	got := h.cbs.wait(t, 1)
	if got[0].Status != models.StatusRunning || got[0].RunID != runID || got[0].CPUMillicores != 500 {
		t.Fatalf("running callback = %+v", got[0])
	}
	time.Sleep(50 * time.Millisecond)
	if h.cbs.count() != 1 {
		t.Fatalf("one running callback, got %d", h.cbs.count())
	}
	h.record(t, token, "completed", 600)
	_ = h.m.Finish(runTask, token, models.WorkerFinish{})
	h.exec.set(runTask, ended(executor.StateSucceeded, "", 0, started, started.Add(time.Second)))
	if final := h.cbs.final(t); final.Status != models.StatusCompleted || h.cbs.count() != 2 {
		t.Fatalf("final = %+v after %d callbacks", final, h.cbs.count())
	}
}

// The simulation failed before recording anything (its parameters were
// refused): failed, with the C1 error, and no output.
func TestFailedWithoutRecording(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	cerr := json.RawMessage(`{"phase":"params","message":"n must be at most 5000"}`)
	if err := h.m.Finish(runTask, token, models.WorkerFinish{ExitCode: 2, Error: cerr}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.exec.set(runTask, ended(executor.StateFailed, executor.ReasonError, 2, now, now))
	got := h.cbs.final(t)
	if got.Status != models.StatusFailed || got.OutputURI != "" || string(got.Error) != string(cerr) {
		t.Fatalf("callback = %+v", got)
	}
}

// evicted ends the task as Kubernetes evicting its pod with message.
func evicted(message string) func(*executor.Status) {
	return func(s *executor.Status) {
		ended(executor.StateFailed, executor.ReasonEvicted, 137, time.Now(), time.Now())(s)
		s.Message = message
	}
}

func errorMessage(t *testing.T, st models.RunStatus) (string, string) {
	t.Helper()
	var e struct{ Message, Phase string }
	if err := json.Unmarshal(st.Error, &e); err != nil {
		t.Fatalf("error = %s", st.Error)
	}
	return e.Message, e.Phase
}

// Ends without a recording are status error, and say why.
func TestErrorStatuses(t *testing.T) {
	for _, tc := range []struct {
		name   string
		finish *models.WorkerFinish
		end    func(*executor.Status)
		want   string
		phase  string
	}{
		{"container OOM-killed", nil, ended(executor.StateFailed, executor.ReasonOOMKilled, 137, time.Now(), time.Now()),
			"ran out of memory (its limit is 768 MB)", "limit"},
		{"simulation killed by signal 9", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishKilled, Signal: 9},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "most likely because it ran out of memory", "limit"},
		{"OOM reported by both", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishKilled, Signal: 9},
			ended(executor.StateFailed, executor.ReasonOOMKilled, 3, time.Now(), time.Now()), "ran out of memory (its limit is 768 MB)", "limit"},
		{"step past the time limit", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishTimeLimit},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "after the time limit of 30s", "limit"},
		{"pod deadline (could not start or upload in time)", nil, ended(executor.StateFailed, executor.ReasonDeadlineExceeded, 137, time.Now(), time.Now()),
			"did not finish within 7m30s", ""},
		// Over its own disk limits: the run's doing. Node pressure: not.
		{"evicted over the workspace's limit", nil, evicted(`Usage of EmptyDir volume "workspace" exceeds the limit "1280Mi".`),
			`wrote more than its disk allows and was stopped (Usage of EmptyDir volume "workspace" exceeds the limit "1280Mi")`, "limit"},
		{"evicted over the pod's ephemeral storage", nil, evicted("Pod ephemeral local storage usage exceeds the total limit of containers 2Gi."),
			"wrote more than its disk allows", "limit"},
		{"evicted over the container's ephemeral storage", nil, evicted("Container task exceeded its local ephemeral storage limit \"1Gi\"."),
			"wrote more than its disk allows", "limit"},
		{"evicted under memory pressure", nil, evicted("The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi."),
			"evicted by Kubernetes: The node was low on resource: memory.", ""},
		{"evicted under disk pressure", nil, evicted("The node was low on resource: ephemeral-storage. Container task was using 2Gi, request is 0, has larger consumption of ephemeral-storage."),
			"evicted by Kubernetes: The node was low on resource: ephemeral-storage.", ""},
		{"told to stop with its node", nil, ended(executor.StateFailed, executor.ReasonError, 143, time.Now(), time.Now()),
			"The machine the run was on was stopped, so nothing was recorded. It isn't the simulation's doing: run it again.", ""},
		{"evicted without a message", nil, evicted(""), "evicted by Kubernetes: the node ran short of resources", ""},
		{"recording too large", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishOutputLimit, Message: "the recording is 3 MB; the limit is 2 MB"},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "the recording is 3 MB", "limit"},
		// Before the simulation's code started: the image's or the worker's, not charged.
		{"worker failed", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishInternal, Message: "chaox is not installed"},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "The run did not complete: chaox is not installed.", ""},
		{"runtime broken before the simulation started", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishInternal, Message: "the runtime failed: ImportError: libfoo"},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "The run did not complete: the runtime failed: ImportError: libfoo.", ""},
		// After it started, the run's code ended its own process (BILL F2): charged.
		{"runtime crashed under the simulation", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishExited, Message: "the runtime failed: ValueError: nan"},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "The run did not complete: the runtime failed: ValueError: nan.", "code"},
		{"simulation exited on its own", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishExited, Message: "the simulation process exited with code 5: 42"},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "exited with code 5: 42.", "code"},
		{"simulation exited without saying how", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishExited},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "the simulation exited (exit code 3).", "code"},
		{"simulation killed by another signal", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishKilled, Signal: 15},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "killed by signal 15.", "code"},
		{"simulation crashed", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishKilled, Signal: 11},
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now()), "killed by signal 11.", "code"},
		{"lost worker", nil, func(s *executor.Status) {
			ended(executor.StateFailed, executor.ReasonError, 3, time.Now(), time.Now())(s)
			s.Message = "lost contact with the cloudrunner"
		}, "(exit code 3): lost contact with the cloudrunner", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, nil)
			token := h.submit(t, validRun())
			_, _ = h.m.Input(runTask, token)
			if tc.finish != nil {
				if err := h.m.Finish(runTask, token, *tc.finish); err != nil {
					t.Fatal(err)
				}
			}
			h.exec.set(runTask, tc.end)
			got := h.cbs.final(t)
			msg, phase := errorMessage(t, got)
			if got.Status != models.StatusError || !strings.Contains(msg, tc.want) || phase != tc.phase || got.OutputURI != "" {
				t.Fatalf("callback = %+v, message %q", got, msg)
			}
		})
	}
}

// A run that uploaded part of its recording and then died leaves nothing.
func TestPartialOutputIsRemoved(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	_ = h.upload(token, "frames/000000.cxf.gz", []byte("gz"))
	h.exec.set(runTask, ended(executor.StateFailed, executor.ReasonOOMKilled, 137, time.Now(), time.Now()))
	h.cbs.final(t)
	deadline := time.Now().Add(5 * time.Second)
	for len(h.mem.Keys()) > 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if keys := h.mem.Keys(); len(keys) != 0 {
		t.Fatalf("left behind: %v", keys)
	}
}

func TestCancel(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	_ = h.upload(token, "sim.py", []byte("x"))
	stopped, err := h.m.Cancel(context.Background(), runID)
	if err != nil {
		t.Fatal(err)
	}
	if st := h.status(t); st.Status != models.StatusCanceled || st.CompletedAt == nil {
		t.Fatalf("status = %+v", st)
	}
	// The cancel answers the run's final status itself (BILL F4: the backend charges a started run by it).
	if stopped == nil || stopped.Status != models.StatusCanceled || stopped.CompletedAt == nil || stopped.CPUMillicores == 0 {
		t.Fatalf("cancel answered %+v", stopped)
	}
	if len(h.exec.cancelledTasks()) != 1 || h.exec.cancelledTasks()[0] != runTask {
		t.Fatalf("Job not deleted: %v", h.exec.cancelledTasks())
	}
	if err := h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 5}); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("token after cancel: %v", err)
	}
	again, err := h.m.Cancel(context.Background(), runID)
	if err != nil || again == nil || *again.CompletedAt != *stopped.CompletedAt {
		t.Fatalf("second cancel: %+v, %v", again, err)
	}
	if len(h.mem.Keys()) != 0 {
		t.Fatalf("partial output left: %v", h.mem.Keys())
	}
	time.Sleep(50 * time.Millisecond)
	if h.cbs.terminalCount() != 0 {
		t.Fatal("a cancelled run must not call back its end")
	}
	if _, err := h.m.Cancel(context.Background(), "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown run: %v", err)
	}
	if _, err := h.m.Cancel(context.Background(), "nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bad id: %v", err)
	}
}

// When the Job can't be deleted the run stays as it was, so the backend can
// retry (503 CloudRunNotStopped on its side).
func TestCancelFailureKeepsTheRun(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	h.exec.cancelErr = errors.New("apiserver unavailable")
	if _, err := h.m.Cancel(context.Background(), runID); err == nil {
		t.Fatal("cancel succeeded")
	}
	if st := h.status(t); st.Status != models.StatusRunning {
		t.Fatalf("status = %+v", st)
	}
	if err := h.m.Progress(runTask, token, models.WorkerProgress{StepsCompleted: 1}); err != nil {
		t.Fatalf("the run must keep working: %v", err)
	}
}

// The run ends on its own while a cancel is in flight, and the cancel then
// fails: the run still ends (as it ended), frees its slot and token, and calls
// back, rather than stay stuck.
func TestCancelThatFailsAfterTheRunEnded(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	_, _ = h.m.Input(runTask, token)
	h.record(t, token, "completed", 600)
	_ = h.m.Finish(runTask, token, models.WorkerFinish{})
	h.exec.cancelErr = errors.New("apiserver unavailable")
	h.exec.cancelHook = func() {
		// The Job completes; its watcher sees it while the cancel is in flight.
		h.exec.set(runTask, ended(executor.StateSucceeded, "", 0, time.Now(), time.Now()))
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
			h.m.mu.Lock()
			handed := h.m.tasks[runTask].endedDuringCancel != nil
			h.m.mu.Unlock()
			if handed {
				return
			}
		}
		t.Error("the watcher never handed the end over")
	}
	if _, err := h.m.Cancel(context.Background(), runID); err == nil {
		t.Fatal("the cancel itself failed")
	}
	if got := h.cbs.final(t); got.Status != models.StatusCompleted || got.OutputURI == "" {
		t.Fatalf("callback = %+v", got)
	}
	if st := h.status(t); st.Status != models.StatusCompleted {
		t.Fatalf("status = %+v", st)
	}
	h.m.mu.Lock()
	active := h.m.active
	h.m.mu.Unlock()
	if active != 0 {
		t.Fatalf("%d tasks still active", active)
	}
	if err := h.m.Progress(runTask, token, models.WorkerProgress{}); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("token after the end: %v", err)
	}
}

type unavailableStore struct{ Store }

func (unavailableStore) Get(context.Context, objstore.URI, io.Writer) error {
	return context.DeadlineExceeded
}

// A replica that didn't start the run (or restarted since) reports it from
// the Job and the recording in object storage.
func TestStatusAfterRestart(t *testing.T) {
	h := newHarness(t, nil)
	started := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	annotations := map[string]string{
		AnnotationOutputURI: "s3://chaox/runs/" + runID, AnnotationCPUMillicores: "2000", AnnotationMemoryMB: "2048",
		AnnotationTimeLimit: "600", AnnotationKind: "batch",
	}
	h.exec.st[runTask] = &executor.Status{Name: runTask, State: executor.StateRunning, StartedAt: &started, Annotations: annotations}
	if st := h.status(t); st.Status != models.StatusRunning || st.CPUMillicores != 2000 || st.RunID != runID {
		t.Fatalf("running = %+v", st)
	}
	h.exec.set(runTask, ended(executor.StateSucceeded, "", 0, started, started.Add(61*time.Second)))
	// No run.json: the run ended without a recording.
	if st := h.status(t); st.Status != models.StatusError {
		t.Fatalf("without run.json = %+v", st)
	}
	_ = h.store.Put(context.Background(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/run.json"},
		bytes.NewReader(runJSON("completed", 600, "")), -1, "application/json")
	h.m.store = unavailableStore{h.store}
	if response, err := h.m.Status(context.Background(), runID); response != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("transient read returned a final status: %+v, %v", response, err)
	}
	h.m.store = h.store
	st := h.status(t)
	if st.Status != models.StatusCompleted || st.StepsCompleted != 600 || st.OutputURI != "s3://chaox/runs/"+runID ||
		*st.DurationSeconds != 61 || st.CPUMillicores != 2000 {
		t.Fatalf("completed = %+v", st)
	}
	h.exec.set(runTask, ended(executor.StateFailed, executor.ReasonOOMKilled, 137, started, started))
	_ = h.mem.Delete(context.Background(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/run.json"})
	if msg, _ := errorMessage(t, *h.status(t)); !strings.Contains(msg, "2048 MB") {
		t.Fatalf("OOM message = %q", msg)
	}
	if _, err := h.m.Status(context.Background(), checkID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown run: %v", err)
	}
}

func TestCheckReturnsTheWorkersResult(t *testing.T) {
	h := newHarness(t, nil)
	done := make(chan json.RawMessage, 1)
	go func() {
		res, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "def setup(sim): pass", Seed: ptr(int64(3)), Static: true})
		if err != nil {
			t.Error(err)
		}
		done <- res
	}()
	name := "check-" + checkID
	var token string
	for deadline := time.Now().Add(5 * time.Second); token == "" && time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
		token = taskToken(h.exec.task(name))
	}
	task := h.exec.task(name)
	if task.Labels[LabelKind] != "check" || task.Resources.MemoryLimit != "512Mi" || task.Timeout != 2*time.Minute+10*time.Second+5*time.Minute {
		t.Fatalf("check task = %+v", task)
	}
	input, err := h.m.Input(name, token)
	if err != nil {
		t.Fatal(err)
	}
	var in models.WorkerInput
	_ = json.Unmarshal(input, &in)
	if in.Kind != "check" || in.TimeLimitSeconds != 10 || *in.Seed != 3 || !in.Static {
		t.Fatalf("input = %+v", in)
	}
	if err := h.upload(token, "run.json", []byte("{}")); err == nil {
		t.Fatal("a check uploaded a file")
	}
	if err := h.m.CheckResult(name, token, json.RawMessage(`[]`)); !errors.Is(err, ErrBadUpload) {
		t.Fatalf("not a result: %v", err)
	}
	result := `{"ok":true,"problems":[],"params":[],"seed":3}`
	if err := h.m.CheckResult(name, token, json.RawMessage(result)); err != nil {
		t.Fatal(err)
	}
	if got := <-done; string(got) != result {
		t.Fatalf("result = %s", got)
	}
	// The check's Job is deleted when it ends; checks never call back.
	h.exec.set(name, ended(executor.StateSucceeded, "", 0, time.Now(), time.Now()))
	for deadline := time.Now().Add(5 * time.Second); len(h.exec.cancelledTasks()) == 0 && time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
	}
	if len(h.exec.cancelledTasks()) != 1 || h.cbs.count() != 0 {
		t.Fatalf("cancelled %v, callbacks %d", h.exec.cancelledTasks(), h.cbs.count())
	}
}

// A check that couldn't finish still answers with a C5 result.
func TestFailedChecks(t *testing.T) {
	for _, tc := range []struct {
		name   string
		finish *models.WorkerFinish
		end    func(*executor.Status)
		want   string
	}{
		{"took too long", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishTimeLimit}, nil, "took longer than 10s"},
		{"killed", &models.WorkerFinish{ExitCode: 3, Reason: models.FinishKilled, Signal: 9}, nil, "ran out of memory (its limit is 512 MB)"},
		{"OOM-killed pod", nil, ended(executor.StateFailed, executor.ReasonOOMKilled, 137, time.Now(), time.Now()), "ran out of memory"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, nil)
			done := make(chan json.RawMessage, 1)
			go func() {
				res, _ := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "x"})
				done <- res
			}()
			name := "check-" + checkID
			var token string
			for deadline := time.Now().Add(5 * time.Second); token == "" && time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
				token = taskToken(h.exec.task(name))
			}
			_, _ = h.m.Input(name, token)
			if tc.finish != nil {
				_ = h.m.Finish(name, token, *tc.finish)
			} else {
				h.exec.set(name, tc.end)
			}
			var res struct {
				OK       bool `json:"ok"`
				Problems []struct{ Severity, Message, Phase string }
				Channels struct{ Order []string }
			}
			if err := json.Unmarshal(<-done, &res); err != nil {
				t.Fatal(err)
			}
			if res.OK || len(res.Problems) != 1 || !strings.Contains(res.Problems[0].Message, tc.want) || res.Problems[0].Severity != "error" ||
				res.Channels.Order == nil {
				t.Fatalf("result = %+v", res)
			}
		})
	}
}

// waitForTask waits until the executor has the task and returns its token.
func (h *harness) waitForTask(t *testing.T, name string) string {
	t.Helper()
	var token string
	for deadline := time.Now().Add(5 * time.Second); token == "" && time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
		token = taskToken(h.exec.task(name))
	}
	if token == "" {
		t.Fatalf("%s was never submitted", name)
	}
	return token
}

func TestCheckTimeoutAndConcurrency(t *testing.T) {
	// A check waits at most half of the time that it has to start for a place.
	h := newHarness(t, map[string]string{"CHECK_TIMEOUT_SECONDS": "1", "MAX_CONCURRENT_CHECKS": "1", "JOB_START_ALLOWANCE_SECONDS": "1"})
	errs := make(chan error, 2)
	go func() {
		_, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "x"})
		errs <- err
	}()
	token := h.waitForTask(t, "check-"+checkID)
	if _, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: "11111111-2222-3333-4444-555555555555", Source: "x"}); !errors.Is(err, ErrTooManyChecks) {
		t.Fatalf("second check: %v", err)
	}
	// Its worker starts, then never answers.
	if _, err := h.m.Input("check-"+checkID, token); err != nil {
		t.Fatal(err)
	}
	if err := <-errs; !errors.Is(err, ErrCheckTimeout) {
		t.Fatalf("slow check: %v", err)
	}
	if len(h.exec.cancelledTasks()) != 1 {
		t.Fatalf("the timed-out check's Job must be deleted: %v", h.exec.cancelledTasks())
	}
	// Its slot is free again.
	const next = "11111111-2222-3333-4444-555555555555"
	go func() {
		_, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: next, Source: "x"})
		errs <- err
	}()
	token = h.waitForTask(t, "check-"+next)
	if _, err := h.m.Input("check-"+next, token); err != nil {
		t.Fatal(err)
	}
	if err := <-errs; !errors.Is(err, ErrCheckTimeout) {
		t.Fatalf("next check: %v", err)
	}
}

// A check's time counts from when its worker starts: a pod that waits for a
// node (here 2 s, past CHECK_TIMEOUT_SECONDS) and then answers quickly passes.
func TestCheckTimeCountsFromItsStart(t *testing.T) {
	h := newHarness(t, map[string]string{"CHECK_TIMEOUT_SECONDS": "1", "JOB_START_ALLOWANCE_SECONDS": "30"})
	type answer struct {
		res json.RawMessage
		err error
	}
	done := make(chan answer, 1)
	go func() {
		res, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "x"})
		done <- answer{res, err}
	}()
	name := "check-" + checkID
	token := h.waitForTask(t, name)
	time.Sleep(2 * time.Second)
	if _, err := h.m.Input(name, token); err != nil {
		t.Fatal(err)
	}
	if err := h.m.CheckResult(name, token, json.RawMessage(`{"ok":true,"problems":[]}`)); err != nil {
		t.Fatal(err)
	}
	if got := <-done; got.err != nil || string(got.res) != `{"ok":true,"problems":[]}` {
		t.Fatalf("check = %s, %v", got.res, got.err)
	}
}

// A check whose worker never starts (no node for its pod) is not a timeout of
// its code: ErrCheckNotStarted after JOB_START_ALLOWANCE_SECONDS, and its Job goes.
func TestCheckThatNeverStarts(t *testing.T) {
	h := newHarness(t, map[string]string{"CHECK_TIMEOUT_SECONDS": "1", "JOB_START_ALLOWANCE_SECONDS": "1"})
	start := time.Now()
	_, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "x"})
	if !errors.Is(err, ErrCheckNotStarted) || time.Since(start) > 10*time.Second {
		t.Fatalf("check = %v after %s", err, time.Since(start))
	}
	if len(h.exec.cancelledTasks()) != 1 {
		t.Fatalf("the check's Job must be deleted: %v", h.exec.cancelledTasks())
	}
}

// What one person's checks may take: their time in an hour, and places. Reading
// code takes none of either.
func TestOnePersonsChecks(t *testing.T) {
	h := newHarness(t, map[string]string{"MAX_CONCURRENT_CHECKS": "1", "CHECK_MINUTES_PER_HOUR": "1", "JOB_START_ALLOWANCE_SECONDS": "30"})
	var passed atomic.Int64
	start := time.Now()
	h.m.now = func() time.Time { return start.Add(time.Duration(passed.Load())) }
	check := func(id, person string, static bool, runs time.Duration) error {
		done := make(chan error, 1)
		go func() {
			_, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: id, PersonID: person, Source: "x", Static: static})
			done <- err
		}()
		name := "check-" + id
		token := h.waitForTask(t, name)
		if _, err := h.m.Input(name, token); err != nil {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond) // until the check knows that it started
		passed.Add(int64(runs))
		if err := h.m.CheckResult(name, token, json.RawMessage(`{"ok":true,"problems":[]}`)); err != nil {
			t.Fatal(err)
		}
		err := <-done
		h.exec.set(name, ended(executor.StateSucceeded, "", 0, start, start))
		return err
	}
	if err := check("11111111-2222-3333-4444-555555555551", "eve", false, time.Minute); err != nil {
		t.Fatal(err)
	}
	var used *CheckTimeError
	if _, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, PersonID: "eve", Source: "x"}); !errors.As(err, &used) {
		t.Fatalf("a check after the time is used: %v", err)
	}
	if err := check("11111111-2222-3333-4444-555555555552", "eve", true, 0); err != nil {
		t.Fatalf("reading code: %v", err)
	}
	if err := check("11111111-2222-3333-4444-555555555553", "ann", false, 0); err != nil {
		t.Fatalf("someone else: %v", err)
	}
}

func TestDrainRefusesNewTasks(t *testing.T) {
	h := newHarness(t, nil)
	token := h.submit(t, validRun())
	h.m.Drain()
	if h.m.Ready() {
		t.Fatal("ready while draining")
	}
	req := validRun()
	req.RunID, req.OutputPath, req.CallbackURL = checkID, "", ""
	if _, err := h.m.SubmitRun(context.Background(), req); !errors.Is(err, ErrDraining) {
		t.Fatalf("submit while draining: %v", err)
	}
	// Running tasks keep working and finish.
	if _, err := h.m.Input(runTask, token); err != nil {
		t.Fatal(err)
	}
	idle := make(chan struct{})
	go func() { h.m.WaitIdle(context.Background()); close(idle) }()
	h.exec.set(runTask, ended(executor.StateFailed, executor.ReasonOOMKilled, 137, time.Now(), time.Now()))
	select {
	case <-idle:
	case <-time.After(5 * time.Second):
		t.Fatal("WaitIdle did not return after the last task ended")
	}
}

func TestProcessTasksCapTheirOwnMemory(t *testing.T) {
	h := newHarness(t, map[string]string{"EXECUTOR": "process"})
	token := h.submit(t, validRun())
	input, _ := h.m.Input(runTask, token)
	var in models.WorkerInput
	_ = json.Unmarshal(input, &in)
	if !in.LimitMemory || in.MemoryMB != 768 {
		t.Fatalf("input = %+v", in)
	}
	if envOf(h.exec.task(runTask))[EnvRunnerURL] != "http://127.0.0.1:8081" {
		t.Fatalf("process workers use loopback: %v", envOf(h.exec.task(runTask)))
	}
	// Processes share a user: the token is a stdin secret, never in the environment.
	task := h.exec.task(runTask)
	if _, inEnv := envOf(task)[EnvToken]; inEnv || !strings.HasPrefix(string(task.Secret), "cxr_") {
		t.Fatalf("process token: env %v, secret %q", envOf(task), task.Secret)
	}
}

func TestFileLimit(t *testing.T) {
	total := int64(100 << 20)
	for path, want := range map[string]int64{
		"run.json": 4 << 20, "sim.py": 1 << 20, "metrics.csv": total, "logs.jsonl": total,
		"frames/000000.cxf.gz": 64 << 20, "frames/x.cxf.gz": 0, "events.json": 0, "": 0,
	} {
		if got := FileLimit(path, total); got != want {
			t.Errorf("FileLimit(%q) = %d, want %d", path, got, want)
		}
	}
}

func TestDurationSeconds(t *testing.T) {
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	end := start.Add(1500 * time.Millisecond)
	if d := DurationSeconds(&start, &end); d == nil || *d != 2 {
		t.Fatalf("duration = %v", d)
	}
	if DurationSeconds(nil, &end) != nil || DurationSeconds(&start, nil) != nil {
		t.Fatal("unknown times give no duration")
	}
	if d := DurationSeconds(&end, &start); *d != 0 {
		t.Fatal("negative durations are 0")
	}
}
