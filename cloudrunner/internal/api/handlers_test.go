package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/cloudrunner/internal/runs"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/objstore"
	"github.com/chaox/shared/requestauth"
)

const (
	runID   = "123e4567-e89b-12d3-a456-426614174000"
	checkID = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
)

// TestMain doubles as the run worker: the process executor starts this test
// binary with CHAOX_TASK set, and fakeWorker plays the task named in the
// input's source.
func TestMain(m *testing.M) {
	if os.Getenv(runs.EnvTask) != "" {
		os.Exit(fakeWorker())
	}
	flag.Parse()
	if !testing.Verbose() {
		log.SetOutput(io.Discard)
	}
	os.Exit(m.Run())
}

type workerClient struct {
	base, token string
}

func (c workerClient) do(method, path string, body []byte, length int64) (int, string) {
	req, _ := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	if length >= 0 {
		req.ContentLength = length
	} else {
		req.ContentLength = -1
		req.Body = io.NopCloser(bytes.NewReader(body)) // chunked: no Content-Length
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (c workerClient) send(method, path string, body []byte) int {
	code, _ := c.do(method, path, body, int64(len(body)))
	return code
}

func fakeWorker() int {
	token := os.Getenv(runs.EnvToken)
	if token == "" {
		// The process executor writes it on stdin once this process is non-dumpable, like the real worker.
		_ = makeNonDumpable()
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		token = strings.TrimSpace(line)
	}
	c := workerClient{base: os.Getenv(runs.EnvRunnerURL) + "/v1/tasks/" + os.Getenv(runs.EnvTask), token: token}
	// The process executor passes nothing else from the cloudrunner.
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "S3_") || strings.HasPrefix(name, "STORAGE_") || name == "CALLBACK_SECRET" {
			c.send("POST", "/finish", []byte(`{"exitCode":3,"reason":"internal","message":"leaked `+name+`"}`))
			return 3
		}
	}
	code, body := c.do("GET", "/input", nil, 0)
	if code != 200 {
		return 3
	}
	var in models.WorkerInput
	_ = json.Unmarshal([]byte(body), &in)
	finish := func(f string) int {
		c.send("POST", "/finish", []byte(f))
		var v models.WorkerFinish
		_ = json.Unmarshal([]byte(f), &v)
		return v.ExitCode
	}
	switch strings.TrimSpace(in.Source) {
	case "complete":
		c.send("POST", "/progress", []byte(`{"stepsCompleted":10}`))
		for path, data := range map[string]string{
			"sim.py": "complete\n", "metrics.csv": "step,t,name,value\n10,1,x,2\n", "logs.jsonl": "",
			"frames/000000.cxf.gz": "gzip-bytes",
		} {
			if c.send("PUT", "/files/"+path, []byte(data)) != 204 {
				return finish(`{"exitCode":3,"reason":"internal","message":"upload ` + path + ` failed"}`)
			}
		}
		manifest := `{"format":"chaox-run/1","status":"completed","steps_completed":10,"summary":{"x":2},"error":null,` +
			`"frames":{"chunks":[{"file":"frames/000000.cxf.gz"}]},"metrics":{"file":"metrics.csv"},"logs":{"file":"logs.jsonl"}}`
		if c.send("PUT", "/files/run.json", []byte(manifest)) != 204 {
			return finish(`{"exitCode":3,"reason":"internal","message":"commit failed"}`)
		}
		return finish(`{"exitCode":0}`)
	case "params":
		return finish(`{"exitCode":2,"error":{"phase":"params","message":"unknown parameter m"}}`)
	case "check":
		c.send("POST", "/check-result", []byte(fmt.Sprintf(`{"ok":true,"problems":[],"seed":%d}`, *in.Seed)))
		return finish(`{"exitCode":0}`)
	case "sleep":
		c.send("POST", "/progress", []byte(`{"stepsCompleted":1}`))
		time.Sleep(30 * time.Second)
		return 0
	case "probe":
		return finish(`{"exitCode":3,"reason":"internal","message":"probe:` + probe(c) + `"}`)
	case "stall":
		return finish(`{"exitCode":3,"reason":"internal","message":"stall:` + stall(c) + `"}`)
	case "llm":
		return finish(`{"exitCode":3,"reason":"internal","message":"llm:` + llmProbe(c) + `"}`)
	case "data":
		result, _ := json.Marshal(map[string]any{"ok": true, "data": dataProbe(c, in.Data)})
		c.send("POST", "/check-result", result)
		return finish(`{"exitCode":0}`)
	}
	return 3
}

// dataProbe fetches the task's data files (C16) and makes requests the data
// route must refuse, and reports what it got: each file's status, type,
// length and body, and the refusals that didn't happen.
func dataProbe(c workerClient, files []models.WorkerDataFile) map[string]any {
	got := map[string]any{}
	for _, f := range files {
		req, _ := http.NewRequest("GET", c.base+"/data/"+url.PathEscape(f.Name), nil)
		req.Header.Set("Authorization", "Bearer "+c.token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			got[f.Name] = err.Error()
			continue
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		got[f.Name] = fmt.Sprintf("%d %s %d %s", resp.StatusCode, resp.Header.Get("Content-Type"), resp.ContentLength, body)
	}
	var bad []string
	for what, want := range map[string]int{"/data/other.csv": 404, "/data/..%2Fx": 404, "/data/a.": 404} {
		if code, _ := c.do("GET", what, nil, 0); code != want {
			bad = append(bad, fmt.Sprintf("%s=%d", what, code))
		}
	}
	if len(files) > 0 {
		wrong := workerClient{base: c.base, token: c.token + "x"}
		if code, _ := wrong.do("GET", "/data/"+files[0].Name, nil, 0); code != 401 {
			bad = append(bad, fmt.Sprintf("wrong-token=%d", code))
		}
	}
	got["refusals"] = strings.Join(bad, ",")
	return got
}

// llmProbe sends LLM batches, good and bad, and reports what it got.
func llmProbe(c workerClient) string {
	var bad []string
	expect := func(what string, wantCode int, wantBody string, body []byte) {
		code, got := c.do("POST", "/llm", body, int64(len(body)))
		if code != wantCode || !strings.Contains(got, wantBody) {
			bad = append(bad, fmt.Sprintf("%s=%d %s", what, code, strings.TrimSpace(got)))
		}
	}
	expect("ok", 200, `{"results":[{"text":"re: hi","model":"m","inputTokens":5,"outputTokens":7}]}`,
		[]byte(`{"maxTokens":8,"prompts":["hi"],"system":"s","temperature":0.5,"url":"http://elsewhere"}`))
	expect("cap", 403, `{"error":"The run has made its 2000 model calls.","code":"cap"}`, []byte(`{"maxTokens":8,"prompts":["capped"]}`))
	expect("schema", 200, `"text":"re: hi"`,
		[]byte(`{"maxTokens":8,"prompts":["hi"],"schema":{"type":"object","properties":{"a":{"type":"integer"}}}}`))
	expect("model", 200, `"text":"re: hi"`, []byte(`{"maxTokens":8,"prompts":["hi"],"model":"gemini-4-neon"}`))
	expect("model-with-space", 400, `model must be a model id`, []byte(`{"maxTokens":8,"prompts":["hi"],"model":"a b"}`))
	expect("model-empty", 400, `model must be a model id`, []byte(`{"maxTokens":8,"prompts":["hi"],"model":""}`))
	expect("schema-not-object", 400, `schema must be a JSON object`, []byte(`{"maxTokens":8,"prompts":["hi"],"schema":["object"]}`))
	bigSchema, _ := json.Marshal(map[string]any{"maxTokens": 8, "prompts": []string{"hi"},
		"schema": map[string]string{"d": strings.Repeat("x", 32*1024)}})
	expect("schema-too-large", 400, `schema must be a JSON object of at most 32768 bytes`, bigSchema)
	expect("no-prompts", 400, `"code":"invalid"`, []byte(`{"maxTokens":8,"prompts":[]}`))
	expect("max-tokens", 400, `maxTokens must be 1 to 16384`, []byte(`{"maxTokens":0,"prompts":["a"]}`))
	many, _ := json.Marshal(map[string]any{"maxTokens": 8, "prompts": make([]string, 65)})
	expect("65-prompts", 400, `prompts must be a list of 1 to 64 texts`, many)
	long, _ := json.Marshal(map[string]any{"maxTokens": 8, "prompts": []string{strings.Repeat("é", 32_001)}})
	expect("long-prompt", 400, `at most 32000 characters`, long)
	huge, _ := json.Marshal(map[string]any{"maxTokens": 8, "prompts": []string{strings.Repeat("x", 3<<20)}})
	expect("too-large", 413, `body too large`, huge)
	expect("not-json", 400, `invalid JSON body`, []byte(`{"maxTokens":`))
	wrong := workerClient{base: c.base, token: c.token + "x"}
	if code := wrong.send("POST", "/llm", []byte(`{"maxTokens":8,"prompts":["hi"]}`)); code != 401 {
		bad = append(bad, fmt.Sprintf("wrong-token=%d", code))
	}
	if len(bad) == 0 {
		return "ok"
	}
	return strings.Join(bad, ",")
}

// stall sends a progress report with the task's token but only the first
// byte of its body, and reports whether the server cut it off.
func stall(c workerClient) string {
	u, err := url.Parse(c.base)
	if err != nil {
		return err.Error()
	}
	conn, err := net.Dial("tcp", u.Host)
	if err != nil {
		return err.Error()
	}
	defer conn.Close()
	start := time.Now()
	fmt.Fprintf(conn, "POST %s/progress HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nContent-Length: 100\r\n\r\n{", u.Path, c.token)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, _ = io.Copy(io.Discard, conn) // until the server answers and closes
	if took := time.Since(start); took > 5*time.Second {
		return "held-" + took.Round(time.Second).String()
	}
	return "cut"
}

// probe makes requests the worker API must refuse and reports what it got.
func probe(c workerClient) string {
	var bad []string
	expect := func(what string, want, got int) {
		if got != want {
			bad = append(bad, fmt.Sprintf("%s=%d(want %d)", what, got, want))
		}
	}
	wrong := workerClient{base: c.base, token: c.token + "x"}
	expect("wrong-token", 401, wrong.send("POST", "/progress", []byte(`{"stepsCompleted":1}`)))
	other := workerClient{base: strings.Replace(c.base, "run-", "run-0", 1), token: c.token}
	expect("other-task", 401, other.send("POST", "/progress", []byte(`{"stepsCompleted":1}`)))
	expect("second-input", 409, c.send("GET", "/input", nil))
	expect("not-a-recording-file", 400, c.send("PUT", "/files/notes.txt", []byte("x")))
	expect("nested-frame", 400, c.send("PUT", "/files/frames/a/000000.cxf.gz", []byte("x")))
	code, _ := c.do("PUT", "/files/sim.py", []byte("x"), -1)
	expect("no-content-length", 411, code)
	expect("over-the-file-cap", 413, c.send("PUT", "/files/sim.py", make([]byte, 1<<20+1)))
	expect("invalid-run-json", 422, c.send("PUT", "/files/run.json", []byte(`{"format":"chaox-run/1","status":"done"}`)))
	expect("check-result-from-a-run", 400, c.send("POST", "/check-result", []byte(`{"ok":true}`)))
	expect("upload", 204, c.send("PUT", "/files/sim.py", []byte("x")))
	code, body := c.do("PUT", "/files/sim.py", []byte("y"), 1)
	expect("upload-again", 409, code)
	if !strings.Contains(body, `"code":"already-uploaded"`) {
		bad = append(bad, "upload-again without its code: "+body)
	}
	// Path tricks never reach another task or object.
	req, _ := http.NewRequest("PUT", c.base+"/files/..%2F..%2Fother/run.json", strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+c.token)
	if resp, err := http.DefaultClient.Do(req); err == nil {
		resp.Body.Close()
		if resp.StatusCode == 204 {
			bad = append(bad, "escaped")
		}
	}
	if len(bad) == 0 {
		return "ok"
	}
	return strings.Join(bad, ",")
}

type callbackRecorder struct {
	mu  sync.Mutex
	got []models.RunStatus
	bad int
	srv *httptest.Server
	// The API's LLM endpoint (C18): the batches the cloudrunner forwarded.
	llm []models.LLMForward
}

func (r *callbackRecorder) wait(t *testing.T, n int) []models.RunStatus {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		if len(r.got) >= n {
			defer r.mu.Unlock()
			if r.bad > 0 {
				t.Errorf("%d callbacks had a bad signature", r.bad)
			}
			return append([]models.RunStatus(nil), r.got...)
		}
		r.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected %d callbacks", n)
	return nil
}

// final waits for the run's final callback; a running callback may come first.
func (r *callbackRecorder) final(t *testing.T) models.RunStatus {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		for _, st := range r.got {
			if models.Terminal(st.Status) {
				r.mu.Unlock()
				if r.bad > 0 {
					t.Errorf("%d callbacks had a bad signature", r.bad)
				}
				return st
			}
		}
		r.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("no final callback")
	return models.RunStatus{}
}

type env struct {
	api   http.Handler
	mem   *objstore.MemoryStore
	calls *callbackRecorder
	now   time.Time
}

func setup(t *testing.T, extra map[string]string) *env {
	t.Helper()
	return setupStore(t, extra, objstore.NewMemoryStore(), nil)
}

// setupStore is setup with the given memory store, served through wrap when
// wrap isn't nil (a test's slow store, say).
func setupStore(t *testing.T, extra map[string]string, mem *objstore.MemoryStore, wrap objstore.Store) *env {
	t.Helper()
	calls := &callbackRecorder{}
	verifier := &requestauth.Verifier{Secret: "shh", MaxBody: 4 << 20, Now: time.Now}
	calls.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		if strings.HasSuffix(req.URL.Path, "/llm") {
			var batch models.LLMForward
			_ = json.Unmarshal(body, &batch)
			calls.mu.Lock()
			calls.llm = append(calls.llm, batch)
			calls.mu.Unlock()
			switch {
			case verifier.Check(req, body) != nil || req.URL.Path != "/api/runs/"+batch.RunID+"/llm":
				w.WriteHeader(http.StatusUnauthorized)
			case batch.Prompts[0] == "capped":
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `{"type":"llm-cap","detail":"The run has made its 2000 model calls."}`)
			case strings.HasPrefix(batch.Prompts[0], "agent "): // the end-to-end test's agents: JSON answers
				results := make([]string, len(batch.Prompts))
				for i := range batch.Prompts {
					results[i] = `{"text":"{\"move\": \"left\"}","model":"m","inputTokens":5,"outputTokens":3}`
				}
				_, _ = io.WriteString(w, `{"results":[`+strings.Join(results, ",")+`]}`)
			default:
				_, _ = io.WriteString(w, `{"results":[{"text":"re: `+batch.Prompts[0]+`","model":"m","inputTokens":5,"outputTokens":7,"extra":1}]}`)
			}
			return
		}
		var st models.RunStatus
		_ = json.Unmarshal(body, &st)
		calls.mu.Lock()
		calls.got = append(calls.got, st)
		if (&requestauth.Verifier{Secret: "shh"}).Check(req, body) != nil {
			calls.bad++
		}
		calls.mu.Unlock()
	}))
	t.Cleanup(calls.srv.Close)

	vars := map[string]string{
		"EXECUTOR": "process", "PROCESS_WORK_DIR": t.TempDir(), "PROCESS_KILL_GRACE_SECONDS": "1",
		"STORAGE_PROVIDER": "s3", "STORAGE_BUCKET": "chaox", "S3_ENDPOINT": "http://minio:9000",
		"S3_ACCESS_KEY_ID": "k", "S3_SECRET_ACCESS_KEY": "s", "CALLBACK_SECRET": "shh",
		"CALLBACK_BASE_URL": calls.srv.URL + "/api", "RUN_MAX_OUTPUT_MB": "4",
	}
	for k, v := range extra {
		vars[k] = v
	}
	cfg, err := config.LoadFrom(func(k string) (string, bool) { v, ok := vars[k]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := extra["WORKER_COMMAND"]; !ok {
		cfg.WorkerCommand = []string{os.Args[0]} // this binary plays the worker (TestMain)
	}
	exec, err := cfg.Executor.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	factory := objstore.MemoryFactory(mem)
	if wrap != nil {
		factory = func(context.Context, objstore.Config) (objstore.Store, error) { return wrap, nil }
	}
	store := objstore.NewWithFactories(cfg.Storage, map[string]objstore.Factory{objstore.SchemeS3: factory})
	ctx, cancel := context.WithCancel(context.Background())

	manager := runs.NewManager(ctx, cfg, exec, exec, store, &callback.Sender{Secret: "shh", Attempts: 1})
	manager.PollInterval, manager.FastPollInterval = 20*time.Millisecond, 10*time.Millisecond
	// The worker API, where the fake workers connect. Nothing was submitted
	// yet, so setting WORKER_URL now races with nothing.
	workerSrv := httptest.NewServer(NewWorkerServer(cfg, manager).Handler())
	t.Cleanup(workerSrv.Close)
	cfg.WorkerURL = workerSrv.URL
	t.Cleanup(func() {
		cancel()
		_ = exec.Close()
		manager.Wait()
	})
	return &env{api: NewServer(cfg, manager, exec).Handler(), mem: mem, calls: calls, now: time.Now()}
}

// do sends a request to the backend API, signed unless sign is false.
func (e *env) do(t *testing.T, method, target string, body any, sign bool) (int, []byte) {
	t.Helper()
	var raw []byte
	if body != nil {
		raw, _ = json.Marshal(body)
	}
	req := httptest.NewRequest(method, target, bytes.NewReader(raw))
	if sign {
		requestauth.SignRequest(req, "shh", raw, time.Now())
	}
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func runRequest(source string) map[string]any {
	return map[string]any{
		"runId": runID, "kind": "quick", "source": source, "params": map[string]any{"n": 3}, "seed": 1,
		"steps": 10, "dt": 0.1, "recordEvery": nil, "maxFrames": 2000, "timeLimitSeconds": 30,
		"cpuMillicores": 1000, "memoryMb": 512, "outputPath": "runs/" + runID, "callbackUrl": "/runs/" + runID + "/callback",
	}
}

func TestRequestsMustBeSigned(t *testing.T) {
	e := setup(t, nil)
	for _, r := range []struct{ method, target string }{
		{"POST", "/run"}, {"POST", "/check"}, {"GET", "/run/" + runID}, {"DELETE", "/run/" + runID},
	} {
		if code, _ := e.do(t, r.method, r.target, runRequest("complete"), false); code != http.StatusUnauthorized {
			t.Errorf("unsigned %s %s: %d", r.method, r.target, code)
		}
	}
	// Signed for another body.
	raw, _ := json.Marshal(runRequest("complete"))
	req := httptest.NewRequest("POST", "/run", bytes.NewReader(raw))
	requestauth.SignRequest(req, "shh", []byte("{}"), time.Now())
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("signature over another body: %d", rec.Code)
	}
	if code, _ := e.do(t, "GET", "/health", nil, false); code != http.StatusOK {
		t.Fatalf("health: %d", code)
	}
}

func TestRunEndToEnd(t *testing.T) {
	e := setup(t, nil)
	code, body := e.do(t, "POST", "/run", runRequest("complete"), true)
	if code != http.StatusAccepted || string(body) != `{"runId":"`+runID+`","status":"queued"}`+"\n" {
		t.Fatalf("POST /run: %d %s", code, body)
	}
	if code, _ := e.do(t, "POST", "/run", runRequest("complete"), true); code != http.StatusConflict {
		t.Fatalf("duplicate: %d", code)
	}
	got := e.calls.final(t)
	if got.Status != models.StatusCompleted || got.StepsCompleted != 10 || got.OutputURI != "s3://chaox/runs/"+runID ||
		string(got.Summary) != `{"x":2}` || got.DurationSeconds == nil || got.StartedAt == nil || got.CPUMillicores != 1000 {
		t.Fatalf("callback = %+v", got)
	}
	keys := e.mem.Keys()
	if len(keys) != 5 {
		t.Fatalf("stored = %v", keys)
	}
	for _, k := range keys {
		if !strings.HasPrefix(k, "s3://chaox/runs/"+runID+"/") {
			t.Fatalf("stored outside the run: %s", k)
		}
	}
	code, body = e.do(t, "GET", "/run/"+runID, nil, true)
	var st models.RunStatus
	_ = json.Unmarshal(body, &st)
	if code != http.StatusOK || st.Status != models.StatusCompleted {
		t.Fatalf("GET: %d %s", code, body)
	}
}

func TestRunWhoseParametersWereRefused(t *testing.T) {
	e := setup(t, nil)
	if code, body := e.do(t, "POST", "/run", runRequest("params"), true); code != http.StatusAccepted {
		t.Fatalf("POST: %d %s", code, body)
	}
	got := e.calls.final(t)
	if got.Status != models.StatusFailed || got.OutputURI != "" || !strings.Contains(string(got.Error), `"phase":"params"`) {
		t.Fatalf("callback = %+v", got)
	}
}

func TestCheckEndToEnd(t *testing.T) {
	e := setup(t, nil)
	code, body := e.do(t, "POST", "/check", map[string]any{"checkId": checkID, "source": "check", "seed": 7}, true)
	if code != http.StatusOK || string(body) != `{"ok":true,"problems":[],"seed":7}` {
		t.Fatalf("POST /check: %d %s", code, body)
	}
	if code, _ := e.do(t, "POST", "/check", map[string]any{"checkId": "nope", "source": "check"}, true); code != http.StatusBadRequest {
		t.Fatalf("bad check id: %d", code)
	}
}

func TestCheckTimeoutIs504(t *testing.T) {
	e := setup(t, map[string]string{"CHECK_TIMEOUT_SECONDS": "1"})
	start := time.Now()
	code, _ := e.do(t, "POST", "/check", map[string]any{"checkId": checkID, "source": "sleep"}, true)
	if code != http.StatusGatewayTimeout || time.Since(start) > 10*time.Second {
		t.Fatalf("slow check: %d after %s", code, time.Since(start))
	}
}

// A check whose worker never started is a 503 the backend can tell apart, not a
// 504 (the check's code never ran).
func TestCheckNotStartedIs503(t *testing.T) {
	rec := httptest.NewRecorder()
	writeManagerError(rec, "check", runs.ErrCheckNotStarted)
	var body models.ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusServiceUnavailable ||
		body.Code != CodeCheckNotStarted || body.Error == "" {
		t.Fatalf("not started: %d %s", rec.Code, rec.Body)
	}
	rec = httptest.NewRecorder()
	writeManagerError(rec, "check", runs.ErrDraining)
	if rec.Code != http.StatusServiceUnavailable || strings.Contains(rec.Body.String(), `"code"`) {
		t.Fatalf("draining: %d %s", rec.Code, rec.Body)
	}
}

// The two 429s of a check: a place is free in a moment, a person's time isn't.
func TestCheckRefusalsThatPass(t *testing.T) {
	for _, tc := range []struct {
		err         error
		code, after string
	}{
		{runs.ErrTooManyChecks, "", ""},
		{&runs.CheckTimeError{Wait: 90*time.Second + time.Millisecond}, CodeCheckTimeUsed, "91"},
	} {
		rec := httptest.NewRecorder()
		writeManagerError(rec, "check", tc.err)
		var body models.ErrorResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusTooManyRequests ||
			body.Code != tc.code || rec.Header().Get("Retry-After") != tc.after {
			t.Fatalf("%v: %d %v %s", tc.err, rec.Code, rec.Header(), rec.Body)
		}
	}
}

func TestCancelEndToEnd(t *testing.T) {
	e := setup(t, nil)
	if code, _ := e.do(t, "POST", "/run", runRequest("sleep"), true); code != http.StatusAccepted {
		t.Fatal(code)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, body := e.do(t, "GET", "/run/"+runID, nil, true)
		var st models.RunStatus
		_ = json.Unmarshal(body, &st)
		if st.Status == models.StatusRunning && st.StepsCompleted == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("never running: %s", body)
		}
		time.Sleep(20 * time.Millisecond)
	}
	// DELETE answers the run's final status: it had started, so with when and for how long (BILL F4).
	code, stopped := e.do(t, "DELETE", "/run/"+runID, nil, true)
	var final models.RunStatus
	if err := json.Unmarshal(stopped, &final); code != http.StatusOK || err != nil || final.Status != models.StatusCanceled ||
		final.StartedAt == nil || final.DurationSeconds == nil || final.RunID != runID {
		t.Fatalf("DELETE: %d %s", code, stopped)
	}
	_, body := e.do(t, "GET", "/run/"+runID, nil, true)
	if !strings.Contains(string(body), `"status":"canceled"`) {
		t.Fatalf("after cancel: %s", body)
	}
	// Again: the same end, still answered.
	if code, again := e.do(t, "DELETE", "/run/"+runID, nil, true); code != http.StatusOK || !strings.Contains(string(again), `"status":"canceled"`) {
		t.Fatalf("second DELETE: %d %s", code, again)
	}
	time.Sleep(200 * time.Millisecond)
	e.calls.mu.Lock()
	defer e.calls.mu.Unlock()
	if len(e.calls.got) != 1 || e.calls.got[0].Status != models.StatusRunning {
		t.Fatalf("a cancelled run calls back that it ran, not its end: %+v", e.calls.got)
	}
}

// A run's LLM batches reach the API signed, under the run's own id, with only
// the protocol's fields, and the API's answers and refusals come back.
func TestRunLLMBatchesThroughTheWorkerPort(t *testing.T) {
	e := setup(t, nil)
	if code, body := e.do(t, "POST", "/run", runRequest("llm"), true); code != http.StatusAccepted {
		t.Fatalf("POST: %d %s", code, body)
	}
	if got := e.calls.final(t); !strings.Contains(string(got.Error), "llm:ok") {
		t.Fatalf("llm: %s", got.Error)
	}
	e.calls.mu.Lock()
	defer e.calls.mu.Unlock()
	if len(e.calls.llm) != 4 || e.calls.llm[0].RunID != runID || *e.calls.llm[0].System != "s" ||
		*e.calls.llm[0].Temperature != 0.5 || e.calls.llm[0].MaxTokens != 8 || e.calls.llm[0].Schema != nil ||
		e.calls.llm[0].Model != nil {
		t.Fatalf("forwarded %+v", e.calls.llm)
	}
	if got := string(e.calls.llm[2].Schema); got != `{"type":"object","properties":{"a":{"type":"integer"}}}` {
		t.Fatalf("the schema went as %s", got)
	}
	if got := e.calls.llm[3].Model; got == nil || *got != "gemini-4-neon" {
		t.Fatalf("the model went as %v", got)
	}
}

func TestWorkerAPIRefusesWhatItShould(t *testing.T) {
	e := setup(t, nil)
	if code, body := e.do(t, "POST", "/run", runRequest("probe"), true); code != http.StatusAccepted {
		t.Fatalf("POST: %d %s", code, body)
	}
	got := e.calls.final(t)
	if !strings.Contains(string(got.Error), "probe:ok") {
		t.Fatalf("probe: %s", got.Error)
	}
}

// The worker port's body deadlines hold for a token holder too (the logging
// middleware must let them reach the connection).
func TestWorkerAPICutsOffATokenHoldersStalledBody(t *testing.T) {
	old := smallBodyTime
	smallBodyTime = 300 * time.Millisecond
	t.Cleanup(func() { smallBodyTime = old })
	e := setup(t, nil)
	if code, body := e.do(t, "POST", "/run", runRequest("stall"), true); code != http.StatusAccepted {
		t.Fatalf("POST: %d %s", code, body)
	}
	if got := e.calls.final(t); !strings.Contains(string(got.Error), "stall:cut") {
		t.Fatalf("stall: %s", got.Error)
	}
}

func TestBackendAPIErrors(t *testing.T) {
	e := setup(t, nil)
	for _, tc := range []struct {
		method, target string
		body           any
		want           int
	}{
		{"POST", "/run", map[string]any{"runId": runID, "kind": "quick"}, http.StatusBadRequest},
		{"POST", "/run", "not an object", http.StatusBadRequest},
		{"POST", "/run", map[string]any{"runId": runID, "kind": "quick", "source": strings.Repeat("x", 3<<20)}, http.StatusRequestEntityTooLarge},
		{"GET", "/run/" + runID, nil, http.StatusNotFound},
		{"GET", "/run/not-a-uuid", nil, http.StatusNotFound},
		{"DELETE", "/run/" + runID, nil, http.StatusNotFound},
	} {
		if code, body := e.do(t, tc.method, tc.target, tc.body, true); code != tc.want {
			t.Errorf("%s %s: %d %s, want %d", tc.method, tc.target, code, body, tc.want)
		}
	}
}
