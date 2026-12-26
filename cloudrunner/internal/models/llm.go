package models

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"unicode/utf8"
)

// Limits of one LLM batch (C18), on the worker port and towards the API.
const (
	// MaxLLMBodyBytes caps a worker's LLM request body.
	MaxLLMBodyBytes = 2 << 20
	// MaxLLMPrompts is the most prompts one batch may have.
	MaxLLMPrompts = 64
	// MaxLLMTextChars caps each prompt and the system text, in characters.
	MaxLLMTextChars = 32_000
	// MaxLLMOutputTokens caps maxTokens (the API caps it further, to
	// Ai:Llm:MaxOutputTokensPerCall).
	MaxLLMOutputTokens = 16_384
	// MaxLLMSchemaBytes caps a batch's schema, as JSON.
	MaxLLMSchemaBytes = 32 * 1024
	// MaxLLMModelChars caps a batch's model id (the API checks that the
	// server offers it).
	MaxLLMModelChars = 200
)

// LLM error codes, as cx.LLMError reports them.
const (
	LLMCodeCap         = "cap"
	LLMCodeRefused     = "refused"
	LLMCodeInvalid     = "invalid"
	LLMCodeTimeout     = "timeout"
	LLMCodeUnavailable = "unavailable"
	LLMCodeProvider    = "provider"
)

// LLMCode returns code when it is one of the protocol's, else "provider".
func LLMCode(code string) string {
	switch code {
	case LLMCodeCap, LLMCodeRefused, LLMCodeInvalid, LLMCodeTimeout, LLMCodeUnavailable, LLMCodeProvider:
		return code
	}
	return LLMCodeProvider
}

// LLMRequest is a worker's POST {worker}/v1/tasks/{task}/llm: one
// cx.llm_batch of prompts that share the system text, the output cap, the
// temperature, the schema (optional: the JSON schema the API may ask its
// model to answer in) and the model (optional: one the server offers; the
// API's Ai:Llm:Model without one). The cloudrunner forwards it to the API as
// LLMForward.
type LLMRequest struct {
	System      *string         `json:"system,omitempty"`
	MaxTokens   int             `json:"maxTokens"`
	Temperature *float64        `json:"temperature,omitempty"`
	Schema      json.RawMessage `json:"schema,omitempty"`
	Model       *string         `json:"model,omitempty"`
	Prompts     []string        `json:"prompts"`
}

// ValidLLMModel reports whether model is a usable model id: 1 to
// MaxLLMModelChars printable ASCII characters without spaces.
func ValidLLMModel(model string) bool {
	if len(model) < 1 || len(model) > MaxLLMModelChars {
		return false
	}
	for i := 0; i < len(model); i++ {
		if model[i] <= ' ' || model[i] > '~' {
			return false
		}
	}
	return true
}

// Validate checks the request's shape and sizes.
func (r *LLMRequest) Validate() error {
	if len(r.Prompts) < 1 || len(r.Prompts) > MaxLLMPrompts {
		return fmt.Errorf("prompts must be a list of 1 to %d texts", MaxLLMPrompts)
	}
	for _, p := range r.Prompts {
		if !utf8.ValidString(p) || utf8.RuneCountInString(p) > MaxLLMTextChars {
			return fmt.Errorf("every prompt must be UTF-8 text of at most %d characters", MaxLLMTextChars)
		}
	}
	if r.System != nil && (!utf8.ValidString(*r.System) || utf8.RuneCountInString(*r.System) > MaxLLMTextChars) {
		return fmt.Errorf("system must be UTF-8 text of at most %d characters", MaxLLMTextChars)
	}
	if r.MaxTokens < 1 || r.MaxTokens > MaxLLMOutputTokens {
		return fmt.Errorf("maxTokens must be 1 to %d", MaxLLMOutputTokens)
	}
	if t := r.Temperature; t != nil && (math.IsNaN(*t) || *t < 0 || *t > 2) {
		return errors.New("temperature must be 0 to 2")
	}
	if r.Model != nil && !ValidLLMModel(*r.Model) {
		return fmt.Errorf("model must be a model id of 1 to %d printable characters without spaces", MaxLLMModelChars)
	}
	if len(r.Schema) > 0 {
		var schema map[string]json.RawMessage
		if len(r.Schema) > MaxLLMSchemaBytes || !bytes.HasPrefix(bytes.TrimSpace(r.Schema), []byte("{")) ||
			json.Unmarshal(r.Schema, &schema) != nil {
			return fmt.Errorf("schema must be a JSON object of at most %d bytes", MaxLLMSchemaBytes)
		}
	}
	return nil
}

// LLMForward is the body of the cloudrunner's POST {CALLBACK_BASE_URL}/runs/{runId}/llm:
// the worker's request with the run it belongs to.
type LLMForward struct {
	RunID string `json:"runId"`
	LLMRequest
}

// LLMItemError is why one prompt of a batch got no answer.
type LLMItemError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// LLMResult answers one prompt: its text, or an error.
type LLMResult struct {
	Text         *string       `json:"text,omitempty"`
	Model        string        `json:"model,omitempty"`
	InputTokens  int64         `json:"inputTokens"`
	OutputTokens int64         `json:"outputTokens"`
	Note         string        `json:"note,omitempty"` // for the run's log
	Error        *LLMItemError `json:"error,omitempty"`
}

// LLMAnswer is the answer to an LLM batch: one result per prompt, in order.
type LLMAnswer struct {
	Results []LLMResult `json:"results"`
}

// LLMErrorResponse is what the worker port answers when a batch fails as a
// whole: a message and the protocol's code.
type LLMErrorResponse struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}
