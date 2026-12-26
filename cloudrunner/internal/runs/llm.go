package runs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/requestauth"
)

// LLMTimeout bounds one batch's round trip to the API (which bounds each
// model call by Ai:Llm:TimeoutSeconds and runs Ai:Llm:MaxConcurrency at once).
const LLMTimeout = 300 * time.Second

// maxLLMAnswerBytes caps what the cloudrunner reads of the API's answer.
const maxLLMAnswerBytes = 16 << 20

var (
	// ErrLLMBusy: the task's previous batch is still being answered (429; the
	// worker asks again). Its worker sends one at a time.
	ErrLLMBusy = errors.New("the task's previous LLM batch is still being answered")
)

// LLMError is an LLM batch the API refused or couldn't answer, with the
// protocol's code (cx.LLMError's) and the status the worker port answers.
type LLMError struct {
	Status  int
	Code    string
	Message string
}

func (e *LLMError) Error() string { return e.Code + ": " + e.Message }

// LLMForwarder sends a run's LLM batch to the API.
type LLMForwarder interface {
	Forward(ctx context.Context, runID string, req models.LLMRequest) (*models.LLMAnswer, error)
}

// SetLLMForwarder replaces where LLM batches go (tests).
func (m *Manager) SetLLMForwarder(f LLMForwarder) { m.llm = f }

// LLM answers a run's batch of cx.llm() prompts (C18): the token must open a
// run (not a check) whose worker fetched its input and hasn't finished, and
// only one batch per task is in flight. The batch goes to the API under the
// task's own run id, never one the worker names.
func (m *Manager) LLM(ctx context.Context, name, token string, req models.LLMRequest) (*models.LLMAnswer, error) {
	m.mu.Lock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	if t.kind == config.KindCheck {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: checks don't call models", ErrBadUpload)
	}
	if t.llmBusy {
		m.mu.Unlock()
		return nil, ErrLLMBusy
	}
	t.llmBusy = true
	runID := strings.ToLower(t.id)
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		t.llmBusy = false
		m.mu.Unlock()
	}()
	return m.llm.Forward(ctx, runID, req)
}

// HTTPLLMForwarder posts batches to {CALLBACK_BASE_URL}/runs/{runId}/llm,
// signed like the backend's requests to the cloudrunner (X-Chaox-Timestamp,
// X-Chaox-Signature over the method, target, timestamp and body), so the API
// knows they come from here and a captured request can't be replayed later or
// for another run.
type HTTPLLMForwarder struct {
	BaseURL string
	Secret  string
	Client  *http.Client
	Now     func() time.Time
}

// NewHTTPLLMForwarder forwards to baseURL (CALLBACK_BASE_URL) with secret.
func NewHTTPLLMForwarder(baseURL, secret string) *HTTPLLMForwarder {
	return &HTTPLLMForwarder{BaseURL: baseURL, Secret: secret, Client: &http.Client{Timeout: LLMTimeout}, Now: time.Now}
}

// Forward sends one batch and returns the answer, or an *LLMError.
func (f *HTTPLLMForwarder) Forward(ctx context.Context, runID string, req models.LLMRequest) (*models.LLMAnswer, error) {
	target, err := callback.ResolveURL(f.BaseURL, "/runs/"+runID+"/llm")
	if err != nil {
		return nil, &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, "the cloudrunner can't reach the API"}
	}
	// Not HTML-escaped: the forwarded body stays within twice the worker's
	// (only U+2028 and U+2029 grow), which the API's cap allows for.
	body, err := callback.Marshal(models.LLMForward{RunID: runID, LLMRequest: req})
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	requestauth.SignRequest(httpReq, f.Secret, body, f.Now())
	resp, err := f.Client.Do(httpReq)
	if err != nil {
		var timeout interface{ Timeout() bool }
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) {
			return nil, &LLMError{http.StatusGatewayTimeout, models.LLMCodeTimeout, "the model didn't answer in time"}
		}
		return nil, &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, "the API couldn't be reached"}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxLLMAnswerBytes+1))
	if err != nil || len(data) > maxLLMAnswerBytes {
		return nil, &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, "the API's answer couldn't be read"}
	}
	if resp.StatusCode != http.StatusOK {
		return nil, problemError(resp.StatusCode, data)
	}
	var answer models.LLMAnswer
	if err := json.Unmarshal(data, &answer); err != nil || len(answer.Results) != len(req.Prompts) {
		return nil, &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, "the API's answer didn't have one result per prompt"}
	}
	for i := range answer.Results {
		r := &answer.Results[i]
		if r.Error != nil {
			r.Text = nil
			r.Error.Code = models.LLMCode(r.Error.Code)
		} else if r.Text == nil {
			r.Error = &models.LLMItemError{Code: models.LLMCodeProvider, Message: "the API's answer has no text for this prompt"}
		}
		r.InputTokens, r.OutputTokens = max(0, r.InputTokens), max(0, r.OutputTokens)
	}
	return &answer, nil
}

// problemError maps the API's problem answer (RFC 9457, its type a code) to
// what the worker is told.
func problemError(status int, data []byte) *LLMError {
	var p struct {
		Type    string `json:"type"`
		Title   string `json:"title"`
		Detail  string `json:"detail"`
		Message string `json:"message"` // the API's validation errors: {error, message, details}
	}
	_ = json.Unmarshal(data, &p)
	message := p.Detail
	if message == "" {
		message = p.Title
	}
	if message == "" {
		message = p.Message
	}
	switch {
	case p.Type == "llm-cap":
		return &LLMError{http.StatusForbidden, models.LLMCodeCap, message}
	case status == http.StatusForbidden || status == http.StatusPaymentRequired || status == http.StatusConflict:
		// AI off, not in the workspace's plan, no usage budget, the run has ended.
		return &LLMError{http.StatusForbidden, models.LLMCodeRefused, message}
	case status == http.StatusBadRequest || status == http.StatusRequestEntityTooLarge:
		return &LLMError{http.StatusBadRequest, models.LLMCodeInvalid, message}
	case status == http.StatusGatewayTimeout:
		return &LLMError{http.StatusGatewayTimeout, models.LLMCodeTimeout, message}
	case status == http.StatusUnauthorized || status == http.StatusNotFound:
		// The API refused the cloudrunner's signature or doesn't know the run:
		// a misconfiguration (CALLBACK_SECRET, CALLBACK_BASE_URL), not the run's doing.
		return &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, fmt.Sprintf("the API refused the request (HTTP %d)", status)}
	}
	if message == "" {
		message = fmt.Sprintf("the API answered HTTP %d", status)
	}
	return &LLMError{http.StatusBadGateway, models.LLMCodeUnavailable, message}
}
