package callback

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chaox/shared/requestauth"
)

func TestSendSignsExactBody(t *testing.T) {
	var gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		if err := (&requestauth.Verifier{Secret: "s3cret"}).Check(r, b); err != nil {
			t.Errorf("signature does not match the body that was sent: %v", err)
		}
		if _, legacy := r.Header["X-Callback-Signature"]; legacy {
			t.Error("the body-only signature of backends before 0.4 is no longer sent")
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("content type %q", r.Header.Get("Content-Type"))
		}
	}))
	defer srv.Close()

	s := &Sender{Secret: "s3cret"}
	payload := map[string]any{"status": "Failed", "logs": "line \"one\"\nline two"}
	if err := s.Send(context.Background(), srv.URL, payload); err != nil {
		t.Fatal(err)
	}
	var decoded map[string]string
	if err := json.Unmarshal([]byte(gotBody), &decoded); err != nil || decoded["logs"] != payload["logs"] {
		t.Fatalf("body %q did not round-trip: %v", gotBody, err)
	}
}

// The backend caps a callback at 4 MiB + 64 KiB (RunsEndpoints.CallbackBodyBytes):
// a recording's summary (from its run.json, at most 4 MiB) must arrive the
// size it is, not with each <, > and & as six bytes.
func TestSendDoesNotEscapeHTML(t *testing.T) {
	var got []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, _ = io.ReadAll(r.Body)
		if err := (&requestauth.Verifier{Secret: "s"}).Check(r, got); err != nil {
			t.Errorf("signature does not match the body: %v", err)
		}
	}))
	defer srv.Close()

	summary := json.RawMessage(`{"text": "` + strings.Repeat("<a&b>", 800_000) + `"}`)
	payload := struct {
		Message string          `json:"message"`
		Summary json.RawMessage `json:"summary"`
	}{"x < y && y > z", summary}
	if err := (&Sender{Secret: "s"}).Send(context.Background(), srv.URL, payload); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(got, []byte(`"message":"x < y && y > z"`)) || !bytes.Contains(got, []byte(`"text":"<a&b><a&b>`)) {
		t.Fatalf("escaped or changed: %.120s", got)
	}
	if len(got) > len(summary)+64 || bytes.HasSuffix(got, []byte("\n")) {
		t.Fatalf("sent %d bytes for a %d-byte summary", len(got), len(summary))
	}
}

func TestSendWithoutSecretOmitsHeader(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := r.Header[requestauth.SignatureHeader]; ok {
			t.Error("no signature header expected without a secret")
		}
	}))
	defer srv.Close()
	if err := (&Sender{}).Send(context.Background(), srv.URL, map[string]string{}); err != nil {
		t.Fatal(err)
	}
}

func TestSendRetriesServerErrors(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()
	s := &Sender{Attempts: 3, Backoff: time.Millisecond}
	if err := s.Send(context.Background(), srv.URL, map[string]string{}); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 3 {
		t.Fatalf("calls = %d, want 3", calls.Load())
	}
}

func TestSendDoesNotRetryClientErrors(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	s := &Sender{Attempts: 3, Backoff: time.Millisecond}
	if err := s.Send(context.Background(), srv.URL, map[string]string{}); err == nil {
		t.Fatal("401 must be reported")
	}
	if calls.Load() != 1 {
		t.Fatalf("calls = %d, want 1", calls.Load())
	}
}

func TestTailString(t *testing.T) {
	if TailString("abc", 10) != "abc" {
		t.Fatal("short strings are unchanged")
	}
	if got := TailString("abcdef", 3); got != "def" {
		t.Fatalf("got %q", got)
	}
	// "é" is two bytes; cutting inside it must not leave a broken rune.
	if got := TailString("aé", 1); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestResolveURL(t *testing.T) {
	base := "http://backend:8080/api"
	for raw, want := range map[string]string{
		"/runs/r/callback":                   "http://backend:8080/api/runs/r/callback",
		"http://backend:8080/api/runs/r/x":   "http://backend:8080/api/runs/r/x",
		"HTTP://Backend:8080/api/runs/r/x":   "http://Backend:8080/api/runs/r/x",
		"http://backend:8080/other/path?x=1": "http://backend:8080/other/path?x=1",
	} {
		if got, err := ResolveURL(base, raw); err != nil || got != want {
			t.Errorf("%q -> %q, %v; want %q", raw, got, err, want)
		}
	}
	if got, err := ResolveURL("https://chaox.example.com", "https://chaox.example.com:443/api/x"); err != nil || got == "" {
		t.Errorf("default port: %q %v", got, err)
	}
	for _, raw := range []string{
		"http://evil.example.com/api/runs/r/callback",
		"http://backend:9090/api/x",
		"https://backend:8080/api/x",
		"http://backend:8080@evil.example.com/x",
		"http://user:pw@backend:8080/x",
		"//evil.example.com/x",
		"file:///etc/passwd",
		"runs/r/callback",
		"",
	} {
		if got, err := ResolveURL(base, raw); err == nil {
			t.Errorf("%q was accepted as %q", raw, got)
		}
	}
	if _, err := ResolveURL("backend:8080", "/x"); err == nil {
		t.Error("a base without a scheme was accepted")
	}
}

// Callbacks carry the request signature (requestauth) over the method, the
// path they are posted to, a fresh timestamp and the body, so the backend can
// refuse a replay; every attempt is signed again.
func TestSendSignsTheRequestWithATimestamp(t *testing.T) {
	var attempts atomic.Int32
	clock := time.Unix(1_800_000_000, 0)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		n := attempts.Add(1)
		ts := r.Header.Get(requestauth.TimestampHeader)
		if want := strconv.FormatInt(clock.Unix()+int64(n-1), 10); ts != want {
			t.Errorf("attempt %d: timestamp %q, want %q", n, ts, want)
		}
		v := &requestauth.Verifier{Secret: "s3cret", Now: func() time.Time { return clock }}
		if err := v.Check(r, body); err != nil {
			t.Errorf("attempt %d: %v", n, err)
		}
		if r.URL.Path != "/api/runs/x/callback" {
			t.Errorf("path %q", r.URL.Path)
		}
		if n == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()

	calls := 0
	s := &Sender{Secret: "s3cret", Backoff: time.Millisecond, Now: func() time.Time {
		calls++
		return clock.Add(time.Duration(calls-1) * time.Second)
	}}
	if err := s.Send(context.Background(), srv.URL+"/api/runs/x/callback", map[string]any{"status": "completed"}); err != nil {
		t.Fatal(err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("%d attempts, want 2", attempts.Load())
	}
}
