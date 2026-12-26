package runs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/requestauth"
)

func llmRequest(prompts ...string) models.LLMRequest {
	system := "be brief"
	return models.LLMRequest{System: &system, MaxTokens: 64, Prompts: prompts}
}

// fakeAPI is the backend's POST /api/runs/{runId}/llm: it checks the
// cloudrunner's signature like the backend does and answers as told.
type fakeAPI struct {
	mu     sync.Mutex
	srv    *httptest.Server
	paths  []string
	bodies []models.LLMForward
	sizes  []int
	bad    int
	answer func(models.LLMForward) (int, string)
}

func newFakeAPI(t *testing.T) *fakeAPI {
	f := &fakeAPI{answer: func(req models.LLMForward) (int, string) {
		results := make([]map[string]any, len(req.Prompts))
		for i, p := range req.Prompts {
			results[i] = map[string]any{"text": "re: " + p, "model": "m", "inputTokens": 5, "outputTokens": 7}
		}
		b, _ := json.Marshal(map[string]any{"results": results})
		return 200, string(b)
	}}
	verifier := &requestauth.Verifier{Secret: "shh", MaxBody: 16 << 20, Now: time.Now}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var req models.LLMForward
		_ = json.Unmarshal(body, &req)
		f.mu.Lock()
		f.paths = append(f.paths, r.URL.Path)
		f.bodies = append(f.bodies, req)
		f.sizes = append(f.sizes, len(body))
		if verifier.Check(r, body) != nil {
			f.bad++
			f.mu.Unlock()
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		answer := f.answer
		f.mu.Unlock()
		code, out := answer(req)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = io.WriteString(w, out)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func TestForwardSignsTheBatchForTheRun(t *testing.T) {
	api := newFakeAPI(t)
	f := NewHTTPLLMForwarder(api.srv.URL+"/api", "shh")
	answer, err := f.Forward(context.Background(), "123e4567-e89b-12d3-a456-426614174000", llmRequest("a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	if len(answer.Results) != 2 || *answer.Results[1].Text != "re: b" || answer.Results[0].InputTokens != 5 {
		t.Fatalf("answer = %+v", answer)
	}
	if api.bad != 0 || api.paths[0] != "/api/runs/123e4567-e89b-12d3-a456-426614174000/llm" {
		t.Fatalf("paths %v, %d bad signatures", api.paths, api.bad)
	}
	if got := api.bodies[0]; got.RunID != "123e4567-e89b-12d3-a456-426614174000" || *got.System != "be brief" ||
		got.MaxTokens != 64 || strings.Join(got.Prompts, ",") != "a,b" {
		t.Fatalf("body = %+v", got)
	}
	// Signed with another secret: the API refuses it, and the worker hears the server can't answer.
	wrong := NewHTTPLLMForwarder(api.srv.URL+"/api", "other")
	_, err = wrong.Forward(context.Background(), "123e4567-e89b-12d3-a456-426614174000", llmRequest("a"))
	var llmErr *LLMError
	if !errors.As(err, &llmErr) || llmErr.Code != models.LLMCodeUnavailable || llmErr.Status != http.StatusBadGateway {
		t.Fatalf("wrong secret: %v", err)
	}
}

// apiLLMBodyBytes is the API's cap on a forwarded batch (RunsEndpoints.LlmBodyBytes).
const apiLLMBodyBytes = 2*models.MaxLLMBodyBytes + 64<<10

// The worker sends at most MaxLLMBodyBytes of compact UTF-8 JSON (Python's
// json.dumps(ensure_ascii=False)). Forwarded without HTML escaping, a batch of
// '<' stays the size it was, and one of U+2028 (which encoding/json always
// writes as \u2028, six bytes for three) at most doubles: within the API's cap.
func TestForwardedBatchesStayWithinTheAPIsCap(t *testing.T) {
	for _, tc := range []struct {
		name    string
		char    string
		prompts int
		growth  float64
	}{
		{"html", "<>&", models.MaxLLMPrompts, 1.01},
		{"line separators", "\u2028", 21, 2.01},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prompt := strings.Repeat(tc.char, models.MaxLLMTextChars/utf8.RuneCountInString(tc.char))
			prompts := make([]string, tc.prompts)
			for i := range prompts {
				prompts[i] = prompt
			}
			req := llmRequest(prompts...)
			worker, _ := callback.Marshal(req)
			worker = bytes.ReplaceAll(worker, []byte(`\u2028`), []byte("\u2028"))
			if len(worker) > models.MaxLLMBodyBytes {
				t.Fatalf("the worker's body is %d bytes, over its cap", len(worker))
			}
			var parsed models.LLMRequest
			if err := json.Unmarshal(worker, &parsed); err != nil || parsed.Validate() != nil {
				t.Fatalf("the worker port wouldn't take it: %v %v", err, parsed.Validate())
			}

			api := newFakeAPI(t)
			f := NewHTTPLLMForwarder(api.srv.URL+"/api", "shh")
			if _, err := f.Forward(context.Background(), "123e4567-e89b-12d3-a456-426614174000", parsed); err != nil {
				t.Fatal(err)
			}
			sent := api.sizes[0]
			if sent > apiLLMBodyBytes || float64(sent) > tc.growth*float64(len(worker)) {
				t.Fatalf("forwarded %d bytes for the worker's %d (cap %d)", sent, len(worker), apiLLMBodyBytes)
			}
			if api.bodies[0].Prompts[0] != prompt {
				t.Fatal("the prompt changed on the way")
			}
		})
	}
}

func TestForwardMapsTheAPIsAnswers(t *testing.T) {
	api := newFakeAPI(t)
	f := NewHTTPLLMForwarder(api.srv.URL+"/api", "shh")
	for _, tc := range []struct {
		status       int
		body         string
		code         string
		workerStatus int
		message      string
	}{
		{403, `{"type":"llm-cap","title":"Cap reached","detail":"The run has made its 2000 model calls."}`, "cap", 403, "The run has made its 2000 model calls."},
		{403, `{"type":"llm-refused","detail":"LLM calls are off on this server (Ai:Llm:Enabled)."}`, "refused", 403, "LLM calls are off on this server (Ai:Llm:Enabled)."},
		{402, `{"type":"usage-limit","title":"Usage limit reached"}`, "refused", 403, "Usage limit reached"},
		{402, `{"type":"feature-not-included","detail":"AI isn't included"}`, "refused", 403, "AI isn't included"},
		{409, `{"type":"run-not-active","detail":"The run has ended."}`, "refused", 403, "The run has ended."},
		{400, `{"type":"invalid-request","detail":"prompts: at most 64"}`, "invalid", 400, "prompts: at most 64"},
		{404, `{}`, "unavailable", 502, "the API refused the request (HTTP 404)"},
		{503, `{"type":"usage-unavailable","detail":"The usage service can't be reached."}`, "unavailable", 502, "The usage service can't be reached."},
		{500, `oops`, "unavailable", 502, "the API answered HTTP 500"},
		{504, `{"detail":"slow"}`, "timeout", 504, "slow"},
		{200, `{"results":[]}`, "unavailable", 502, "the API's answer didn't have one result per prompt"},
		{200, `not json`, "unavailable", 502, "the API's answer didn't have one result per prompt"},
	} {
		api.mu.Lock()
		api.answer = func(models.LLMForward) (int, string) { return tc.status, tc.body }
		api.mu.Unlock()
		_, err := f.Forward(context.Background(), "r", llmRequest("a"))
		var llmErr *LLMError
		if !errors.As(err, &llmErr) || llmErr.Code != tc.code || llmErr.Status != tc.workerStatus || llmErr.Message != tc.message {
			t.Errorf("%d %s: %+v", tc.status, tc.body, llmErr)
		}
	}
}

func TestForwardCleansEachResult(t *testing.T) {
	api := newFakeAPI(t)
	api.answer = func(models.LLMForward) (int, string) {
		return 200, `{"results":[{"text":"ok","inputTokens":-4,"secret":"x"},{"error":{"code":"weird","message":"m"},"text":"leak"},{"model":"m"}]}`
	}
	answer, err := NewHTTPLLMForwarder(api.srv.URL+"/api", "shh").Forward(context.Background(), "r", llmRequest("a", "b", "c"))
	if err != nil {
		t.Fatal(err)
	}
	out, _ := json.Marshal(answer)
	want := `{"results":[{"text":"ok","inputTokens":0,"outputTokens":0},` +
		`{"inputTokens":0,"outputTokens":0,"error":{"code":"provider","message":"m"}},` +
		`{"model":"m","inputTokens":0,"outputTokens":0,"error":{"code":"provider","message":"the API's answer has no text for this prompt"}}]}`
	if string(out) != want {
		t.Fatalf("answer = %s", out)
	}
}

func TestForwardTimesOut(t *testing.T) {
	api := newFakeAPI(t)
	api.answer = func(models.LLMForward) (int, string) { time.Sleep(500 * time.Millisecond); return 200, `{}` }
	f := NewHTTPLLMForwarder(api.srv.URL+"/api", "shh")
	f.Client.Timeout = 50 * time.Millisecond
	_, err := f.Forward(context.Background(), "r", llmRequest("a"))
	var llmErr *LLMError
	if !errors.As(err, &llmErr) || llmErr.Code != models.LLMCodeTimeout || llmErr.Status != http.StatusGatewayTimeout {
		t.Fatalf("slow API: %v", err)
	}
	_, err = NewHTTPLLMForwarder("http://127.0.0.1:1/api", "shh").Forward(context.Background(), "r", llmRequest("a"))
	if !errors.As(err, &llmErr) || llmErr.Code != models.LLMCodeUnavailable {
		t.Fatalf("no API: %v", err)
	}
}

// recordingForwarder remembers what the manager forwards, and can hold it.
type recordingForwarder struct {
	mu      sync.Mutex
	runIDs  []string
	hold    chan struct{}
	started chan struct{}
}

func (f *recordingForwarder) Forward(_ context.Context, runID string, req models.LLMRequest) (*models.LLMAnswer, error) {
	f.mu.Lock()
	f.runIDs = append(f.runIDs, runID)
	f.mu.Unlock()
	if f.started != nil {
		f.started <- struct{}{}
	}
	if f.hold != nil {
		<-f.hold
	}
	text := "ok"
	return &models.LLMAnswer{Results: []models.LLMResult{{Text: &text}}}, nil
}

func TestTheManagerForwardsARunsBatchUnderItsOwnRunID(t *testing.T) {
	h := newHarness(t, nil)
	fwd := &recordingForwarder{}
	h.m.SetLLMForwarder(fwd)
	token := h.submit(t, validRun())
	ctx := context.Background()
	// Before the input is fetched, with a wrong token, for another task: refused.
	if _, err := h.m.LLM(ctx, runTask, token, llmRequest("a")); !errors.Is(err, ErrConflict) {
		t.Fatalf("before input: %v", err)
	}
	if _, err := h.m.Input(runTask, token); err != nil {
		t.Fatal(err)
	}
	if _, err := h.m.LLM(ctx, runTask, token+"x", llmRequest("a")); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong token: %v", err)
	}
	if _, err := h.m.LLM(ctx, "run-00000000-0000-0000-0000-000000000000", token, llmRequest("a")); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("other task: %v", err)
	}
	answer, err := h.m.LLM(ctx, runTask, token, llmRequest("a"))
	if err != nil || *answer.Results[0].Text != "ok" {
		t.Fatalf("LLM: %v %+v", err, answer)
	}
	if len(fwd.runIDs) != 1 || fwd.runIDs[0] != strings.ToLower(runID) {
		t.Fatalf("forwarded for %v", fwd.runIDs)
	}
	// After the worker's finish the token no longer works.
	if err := h.m.Finish(runTask, token, models.WorkerFinish{ExitCode: 3, Reason: "internal"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.m.LLM(ctx, runTask, token, llmRequest("a")); err == nil {
		t.Fatal("LLM after finish")
	}
}

func TestOneBatchPerTaskAtATime(t *testing.T) {
	h := newHarness(t, nil)
	fwd := &recordingForwarder{hold: make(chan struct{}), started: make(chan struct{}, 1)}
	h.m.SetLLMForwarder(fwd)
	token := h.submit(t, validRun())
	if _, err := h.m.Input(runTask, token); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := h.m.LLM(context.Background(), runTask, token, llmRequest("a")); done <- err }()
	<-fwd.started
	if _, err := h.m.LLM(context.Background(), runTask, token, llmRequest("b")); !errors.Is(err, ErrLLMBusy) {
		t.Fatalf("second batch at once: %v", err)
	}
	close(fwd.hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	fwd.hold = nil
	if _, err := h.m.LLM(context.Background(), runTask, token, llmRequest("c")); err != nil {
		t.Fatalf("after the first: %v", err)
	}
}

func TestChecksDontCallModels(t *testing.T) {
	h := newHarness(t, nil)
	h.m.SetLLMForwarder(&recordingForwarder{})
	errCh := make(chan error, 1)
	go func() {
		_, err := h.m.Check(context.Background(), models.CheckRequest{CheckID: checkID, Source: "x = 1"})
		errCh <- err
	}()
	var task string
	deadline := time.Now().Add(5 * time.Second)
	for task == "" && time.Now().Before(deadline) {
		h.exec.mu.Lock()
		for name := range h.exec.subs {
			task = name
		}
		h.exec.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	token := taskToken(h.exec.task(task))
	if _, err := h.m.Input(task, token); err != nil {
		t.Fatal(err)
	}
	if _, err := h.m.LLM(context.Background(), task, token, llmRequest("a")); !errors.Is(err, ErrBadUpload) {
		t.Fatalf("a check's LLM call: %v", err)
	}
	_ = h.m.CheckResult(task, token, json.RawMessage(`{"ok":true}`))
	<-errCh
}

func TestRecordingsMayHaveAnLLMFile(t *testing.T) {
	if FileLimit("llm.jsonl", 10<<20) != 10<<20 {
		t.Fatal("llm.jsonl is a recording file")
	}
	manifest := runJSON("completed", 3, `,"llm":{"file":"llm.jsonl","calls":2}`)
	if _, err := parseRunJSON(manifest, map[string]int64{"frames/000000.cxf.gz": 1, "metrics.csv": 1, "logs.jsonl": 1}); err == nil ||
		!strings.Contains(err.Error(), `"llm.jsonl", which was not uploaded`) {
		t.Fatalf("llm.jsonl listed but missing: %v", err)
	}
	if _, err := parseRunJSON(manifest, map[string]int64{"frames/000000.cxf.gz": 1, "metrics.csv": 1, "logs.jsonl": 1, "llm.jsonl": 1}); err != nil {
		t.Fatal(err)
	}
}
