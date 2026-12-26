// Package callback posts signed completion callbacks to the backend.
//
// The body is JSON, signed as every other request between the backend and
// the cloudrunner (package requestauth): X-Chaox-Timestamp and
// X-Chaox-Signature over the method, the target, the timestamp and the exact
// body bytes under the shared secret (CallbackAuth:SharedSecret on the
// backend), so a captured callback can't be replayed later or for another
// path. Each attempt is signed afresh. Only the cloudrunner process holds
// the secret; run jobs never see it.
package callback

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/chaox/shared/requestauth"
)

// Sender posts callbacks with retries.
type Sender struct {
	Secret   string
	Client   *http.Client
	Attempts int              // default 3
	Backoff  time.Duration    // first retry delay, doubled each time; default 2s
	Now      func() time.Time // the clock for request signatures; default time.Now
}

// Marshal is JSON as the backend reads it from the cloudrunner: compact, and
// without the HTML escaping of json.Marshal, which writes each <, > and & as
// six bytes. A run's summary is its own text, so escaping would let a
// callback grow to six times its run.json; the backend's body caps (the
// callback, a run's LLM batch) count on it not growing. Raw JSON values
// (json.RawMessage) are only compacted; in strings U+2028 and U+2029 are
// still written as six bytes (encoding/json always escapes them there).
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// Send marshals payload (Marshal) and posts it to url, retrying on network
// errors and non-2xx responses. A 4xx other than 408/429 is not retried.
func (s *Sender) Send(ctx context.Context, url string, payload any) error {
	body, err := Marshal(payload)
	if err != nil {
		return fmt.Errorf("encode callback: %w", err)
	}
	client := s.Client
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	attempts := s.Attempts
	if attempts <= 0 {
		attempts = 3
	}
	delay := s.Backoff
	if delay <= 0 {
		delay = 2 * time.Second
	}

	var lastErr error
	for i := 0; i < attempts; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
			delay *= 2
		}
		retry, err := s.post(ctx, client, url, body)
		if err == nil {
			return nil
		}
		lastErr = err
		if !retry {
			break
		}
	}
	return lastErr
}

func (s *Sender) post(ctx context.Context, client *http.Client, url string, body []byte) (retry bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if s.Secret != "" {
		now := time.Now
		if s.Now != nil {
			now = s.Now
		}
		requestauth.SignRequest(req, s.Secret, body, now())
	}
	resp, err := client.Do(req)
	if err != nil {
		return true, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return false, nil
	}
	err = fmt.Errorf("callback %s returned HTTP %d", url, resp.StatusCode)
	retry = resp.StatusCode >= 500 || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusTooManyRequests
	return retry, err
}

// TailString keeps the last max bytes of s, cutting at a UTF-8 boundary.
func TailString(s string, max int) string {
	if len(s) <= max {
		return s
	}
	s = s[len(s)-max:]
	i := 0
	for i < len(s) && i < 4 && s[i]&0xC0 == 0x80 { // skip UTF-8 continuation bytes
		i++
	}
	return s[i:]
}

// ResolveURL turns a request's callbackUrl into the URL to post to. A path
// (starting with "/") is appended to base (CALLBACK_BASE_URL); an absolute
// URL must have base's origin (scheme, host and port), so a request can
// never send a signed callback, and its build or run result, anywhere but
// the backend.
func ResolveURL(base, raw string) (string, error) {
	b, err := url.Parse(base)
	if err != nil || (b.Scheme != "http" && b.Scheme != "https") || b.Host == "" {
		return "", fmt.Errorf("CALLBACK_BASE_URL %q is not an absolute http(s) URL", base)
	}
	if strings.HasPrefix(raw, "/") && !strings.HasPrefix(raw, "//") {
		raw = strings.TrimRight(base, "/") + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return "", fmt.Errorf("callbackUrl must be a path or an http(s) URL on %s", origin(b))
	}
	if origin(u) != origin(b) {
		return "", fmt.Errorf("callbackUrl must be a path or an http(s) URL on %s, not %s", origin(b), origin(u))
	}
	return u.String(), nil
}

// origin is scheme://host:port in lower case, with the default port filled in.
func origin(u *url.URL) string {
	scheme := strings.ToLower(u.Scheme)
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[scheme]
	}
	return scheme + "://" + strings.ToLower(u.Hostname()) + ":" + port
}
