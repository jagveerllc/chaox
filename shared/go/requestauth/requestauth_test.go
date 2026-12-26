package requestauth

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Shared with the backend's ServiceRequestSignerTests: both implementations
// must agree.
const (
	vectorSecret    = "chaox-test-secret"
	vectorTimestamp = 1767225600 // 2026-01-01T00:00:00Z
	vectorBody      = `{"buildId":"3f2504e0-4f89-11d3-9a0c-0305e82c3301"}`
	vectorPost      = "71b565b4b68a8e150a08a12f80f1b5a0401a82415c27882103509429f4c4149e"
	vectorGet       = "63d52759a8ac2a11452dee852f228e28784d10b6a12cdeb8c104b11f7045c7af"
)

func TestKnownVectors(t *testing.T) {
	if got := Sign(vectorSecret, "POST", "/build", vectorTimestamp, []byte(vectorBody)); got != vectorPost {
		t.Errorf("POST vector = %s, want %s", got, vectorPost)
	}
	if got := Sign(vectorSecret, "get", "/run/123e4567-e89b-12d3-a456-426614174000", vectorTimestamp, nil); got != vectorGet {
		t.Errorf("GET vector = %s, want %s", got, vectorGet)
	}
}

func handler(t *testing.T, v *Verifier) (http.Handler, *[]string) {
	var seen []string
	h := v.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Method+" "+r.URL.Path+" "+string(b))
		w.WriteHeader(http.StatusAccepted)
	}))
	return h, &seen
}

func TestVerifier(t *testing.T) {
	now := time.Unix(vectorTimestamp, 0)
	v := &Verifier{Secret: vectorSecret, MaxBody: 1 << 10, Now: func() time.Time { return now }}
	h, seen := handler(t, v)

	do := func(method, target, body string, sign func(*http.Request)) int {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		if sign != nil {
			sign(req)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	signed := func(at time.Time, body string) func(*http.Request) {
		return func(r *http.Request) { SignRequest(r, vectorSecret, []byte(body), at) }
	}

	if code := do("POST", "/build", vectorBody, signed(now, vectorBody)); code != http.StatusAccepted {
		t.Fatalf("signed POST = %d", code)
	}
	if len(*seen) != 1 || (*seen)[0] != "POST /build "+vectorBody {
		t.Fatalf("the handler must get the body unchanged: %v", *seen)
	}
	if code := do("GET", "/build/x?verbose=1", "", signed(now.Add(50*time.Second), "")); code != http.StatusAccepted {
		t.Fatalf("signed GET with a query, 4 minutes off = %d", code)
	}

	for name, c := range map[string]struct {
		method, target, body string
		sign                 func(*http.Request)
		want                 int
	}{
		"unsigned":        {"POST", "/build", vectorBody, nil, http.StatusUnauthorized},
		"unsigned DELETE": {"DELETE", "/run/x", "", nil, http.StatusUnauthorized},
		"tampered body":   {"POST", "/build", `{"buildId":"other"}`, signed(now, vectorBody), http.StatusUnauthorized},
		"other path": {"DELETE", "/run/other", "", func(r *http.Request) {
			SignRequest(r, vectorSecret, nil, now)
			r.URL.Path = "/x"
			r.RequestURI = "/run/victim"
		}, http.StatusUnauthorized},
		"other method":    {"DELETE", "/run/x", "", func(r *http.Request) { r.Method = "GET"; SignRequest(r, vectorSecret, nil, now); r.Method = "DELETE" }, http.StatusUnauthorized},
		"wrong secret":    {"POST", "/build", vectorBody, func(r *http.Request) { SignRequest(r, "nope", []byte(vectorBody), now) }, http.StatusUnauthorized},
		"too old":         {"POST", "/build", vectorBody, signed(now.Add(-70*time.Second), vectorBody), http.StatusUnauthorized},
		"from the future": {"POST", "/build", vectorBody, signed(now.Add(70*time.Second), vectorBody), http.StatusUnauthorized},
		"bad timestamp": {"POST", "/build", vectorBody, func(r *http.Request) {
			SignRequest(r, vectorSecret, []byte(vectorBody), now)
			r.Header.Set(TimestampHeader, "soon")
		}, http.StatusUnauthorized},
		"signature only": {"POST", "/build", vectorBody, func(r *http.Request) {
			SignRequest(r, vectorSecret, []byte(vectorBody), now)
			r.Header.Del(TimestampHeader)
		}, http.StatusUnauthorized},
		"non-hex": {"POST", "/build", vectorBody, func(r *http.Request) {
			r.Header.Set(TimestampHeader, strconv.FormatInt(vectorTimestamp, 10))
			r.Header.Set(SignatureHeader, "zz")
		}, http.StatusUnauthorized},
		"body over limit":  {"POST", "/build", strings.Repeat("x", 2<<10), signed(now, strings.Repeat("x", 2<<10)), http.StatusRequestEntityTooLarge},
		"health is exempt": {"GET", "/health/ready", "", nil, http.StatusAccepted},
		"POST /health":     {"POST", "/health", "", nil, http.StatusUnauthorized},
	} {
		if code := do(c.method, c.target, c.body, c.sign); code != c.want {
			t.Errorf("%s: %d, want %d", name, code, c.want)
		}
	}
}

func TestEmptySecretRejectsEverything(t *testing.T) {
	h, _ := handler(t, &Verifier{})
	req := httptest.NewRequest("POST", "/build", strings.NewReader("{}"))
	SignRequest(req, "", []byte("{}"), time.Now())
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("empty secret = %d", rec.Code)
	}
}

// countingReader counts what the verifier reads.
type countingReader struct {
	r io.Reader
	n int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += n
	return n, err
}

// Unsigned, stale or malformed requests are refused before their body is
// read, so they can't make a service buffer it.
func TestWrapReadsNoBodyOfAnUnsignedRequest(t *testing.T) {
	v := &Verifier{Secret: "s", MaxBody: 4 << 20}
	h := v.Wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("handler reached") }))
	for name, set := range map[string]func(*http.Request){
		"unsigned": func(*http.Request) {},
		"stale": func(r *http.Request) {
			r.Header.Set(TimestampHeader, "1")
			r.Header.Set(SignatureHeader, strings.Repeat("a", 64))
		},
		"short signature": func(r *http.Request) {
			r.Header.Set(TimestampHeader, strconv.FormatInt(time.Now().Unix(), 10))
			r.Header.Set(SignatureHeader, "abc")
		},
	} {
		body := &countingReader{r: bytes.NewReader(make([]byte, 2<<20))}
		req := httptest.NewRequest("POST", "/run", body)
		set(req)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized || body.n != 0 {
			t.Errorf("%s: %d after reading %d bytes", name, rec.Code, body.n)
		}
	}
}

// signedHead is a signed POST's request line and headers for body, as a
// client would send them, with Content-Length n (which may exceed body).
func signedHead(path string, body []byte, n int) string {
	ts := time.Now().Unix()
	return fmt.Sprintf("POST %s HTTP/1.1\r\nHost: x\r\n%s: %d\r\n%s: %s\r\nContent-Length: %d\r\n\r\n",
		path, TimestampHeader, ts, SignatureHeader, Sign("s", "POST", path, ts, body), n)
}

// status sends raw on a new connection to srv and returns the response's
// status code (0 if the connection closed without one) and how long it took.
func status(t *testing.T, srv *httptest.Server, raw string) (int, time.Duration) {
	t.Helper()
	c, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	start := time.Now()
	if _, err := io.WriteString(c, raw); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		return 0, time.Since(start)
	}
	resp.Body.Close()
	return resp.StatusCode, time.Since(start)
}

func TestWrapBoundsBodiesReadAtOnce(t *testing.T) {
	v := &Verifier{Secret: "s", MaxBody: 1 << 20, BodySlots: 1, SlotWait: 200 * time.Millisecond}
	srv := httptest.NewServer(v.Wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})))
	defer srv.Close()

	// One request holds the only slot by sending half its body.
	body := []byte(`{"a":1}`)
	slow, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(slow, signedHead("/run", body, len(body))+string(body[:3]))
	time.Sleep(100 * time.Millisecond)

	code, took := status(t, srv, signedHead("/run", body, len(body))+string(body))
	if code != http.StatusServiceUnavailable || took > 2*time.Second {
		t.Fatalf("with every slot taken: %d after %s, want 503 after the slot wait", code, took)
	}
	// Once the slow request finishes, its slot is free again.
	_, _ = slow.Write(body[3:])
	resp, err := http.ReadResponse(bufio.NewReader(slow), nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("slow request: %v %v", resp, err)
	}
	slow.Close()
	if code, _ := status(t, srv, signedHead("/run", body, len(body))+string(body)); code != http.StatusOK {
		t.Fatalf("after the slot was freed: %d", code)
	}
}

func TestWrapBodyDeadline(t *testing.T) {
	v := &Verifier{Secret: "s", MaxBody: 1 << 20, BodyTimeout: 200 * time.Millisecond}
	srv := httptest.NewServer(v.Wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("handler reached")
	})))
	defer srv.Close()
	code, took := status(t, srv, signedHead("/run", []byte("{}"), 100)+"{")
	if code != http.StatusRequestTimeout || took > 3*time.Second {
		t.Fatalf("a body that never ends: %d after %s, want 408 after the deadline", code, took)
	}
}

// The body deadline is cleared once the body is read: the handler may take
// longer (a check waits for its result) without its context being cancelled.
func TestWrapClearsTheBodyDeadline(t *testing.T) {
	v := &Verifier{Secret: "s", MaxBody: 1 << 20, BodyTimeout: 100 * time.Millisecond}
	srv := httptest.NewServer(v.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(500 * time.Millisecond):
		case <-r.Context().Done():
			w.WriteHeader(http.StatusGone)
		}
	})))
	defer srv.Close()
	body := []byte(`{"a":1}`)
	if code, _ := status(t, srv, signedHead("/check", body, len(body))+string(body)); code != http.StatusOK {
		t.Fatalf("a handler outliving the body deadline: %d", code)
	}
}

func TestWrapRefusesADeclaredOversizedBodyUnread(t *testing.T) {
	v := &Verifier{Secret: "s", MaxBody: 1 << 10}
	h := v.Wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("handler reached") }))
	body := &countingReader{r: bytes.NewReader(make([]byte, 4<<10))}
	req := httptest.NewRequest("POST", "/run", body)
	req.ContentLength = 4 << 10
	req.Header.Set(TimestampHeader, strconv.FormatInt(time.Now().Unix(), 10))
	req.Header.Set(SignatureHeader, strings.Repeat("a", 64))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge || body.n != 0 {
		t.Fatalf("%d after reading %d bytes", rec.Code, body.n)
	}
}
