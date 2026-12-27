package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/runs"
	"github.com/chaox/shared/objstore"
)

// countingBody counts what the server reads of a request body.
type countingBody struct {
	r io.Reader
	n atomic.Int64
}

func (b *countingBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	b.n.Add(int64(n))
	return n, err
}

func workerServer(t *testing.T) (*WorkerServer, *config.Config) {
	t.Helper()
	vars := map[string]string{"EXECUTOR": "process", "STORAGE_BUCKET": "chaox", "CALLBACK_SECRET": "shh",
		"WORKER_MAX_CONNS_PER_IP": "2"}
	cfg, err := config.LoadFrom(func(k string) (string, bool) { v, ok := vars[k]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	return NewWorkerServer(cfg, runs.NewManager(t.Context(), cfg, nil, nil, nil, nil)), cfg
}

// Nobody without a task's token makes the cloudrunner read, let alone buffer,
// a request body: every route answers 401 first.
func TestWorkerAPIReadsNoBodyWithoutAToken(t *testing.T) {
	ws, _ := workerServer(t)
	h := ws.Handler()
	for _, route := range []struct{ method, path string }{
		{"POST", "/v1/tasks/run-x/progress"}, {"POST", "/v1/tasks/run-x/check-result"},
		{"POST", "/v1/tasks/run-x/finish"}, {"PUT", "/v1/tasks/run-x/files/sim.py"}, {"POST", "/v1/tasks/run-x/llm"},
	} {
		body := &countingBody{r: bytes.NewReader(make([]byte, 2<<20))}
		req := httptest.NewRequest(route.method, route.path, body)
		req.Header.Set("Authorization", "Bearer cxr_guess")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized || body.n.Load() != 0 {
			t.Errorf("%s %s: %d after reading %d bytes", route.method, route.path, rec.Code, body.n.Load())
		}
	}
}

func serveWorker(t *testing.T, ws *WorkerServer) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := ws.Server()
	go func() { _ = srv.Serve(ws.Listen(l)) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l.Addr().String()
}

func TestWorkerAPIRefusesLargeHeaders(t *testing.T) {
	ws, _ := workerServer(t)
	addr := serveWorker(t, ws)
	req, _ := http.NewRequest("GET", "http://"+addr+"/v1/tasks/run-x/input", nil)
	req.Header.Set("X-Padding", strings.Repeat("a", 16<<10))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("16 KiB of headers: %d", resp.StatusCode)
	}
}

// One address can hold only a few connections open; the rest are closed at
// once, and a freed slot is usable again.
func TestWorkerAPICapsConnectionsPerAddress(t *testing.T) {
	ws, _ := workerServer(t) // WORKER_MAX_CONNS_PER_IP=2
	addr := serveWorker(t, ws)
	var conns []net.Conn
	for i := 0; i < 6; i++ {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
	}
	open := 0
	for _, c := range conns {
		_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		_, err := c.Read(make([]byte, 1))
		if ne, ok := err.(net.Error); ok && ne.Timeout() {
			open++ // still held by the server, waiting for a request
		}
	}
	if open != 2 {
		t.Fatalf("%d connections stayed open, want 2", open)
	}
	for _, c := range conns {
		c.Close()
	}
	time.Sleep(100 * time.Millisecond)
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	fmt.Fprintf(c, "GET /v1/tasks/run-x/input HTTP/1.1\r\nHost: x\r\n\r\n")
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(c).ReadString('\n')
	if err != nil || !strings.Contains(line, "401") {
		t.Fatalf("after closing, a new connection: %q %v", line, err)
	}
}

// A request that sends its headers but stalls its body is cut off.
func TestWorkerAPICutsOffStalledBodies(t *testing.T) {
	old := smallBodyTime
	smallBodyTime = 300 * time.Millisecond
	t.Cleanup(func() { smallBodyTime = old })
	ws, _ := workerServer(t)
	addr := serveWorker(t, ws)
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	start := time.Now()
	// No such task, so 401 without reading; the server then drops the unread
	// body rather than wait for it.
	fmt.Fprintf(c, "POST /v1/tasks/run-x/finish HTTP/1.1\r\nHost: x\r\nContent-Length: 1048576\r\n\r\n{")
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(c)
	if line, _ := r.ReadString('\n'); !strings.Contains(line, "401") {
		t.Fatalf("answer: %q", line)
	}
	_, _ = io.Copy(io.Discard, r) // until the server closes
	if time.Since(start) > 3*time.Second {
		t.Fatalf("the connection stayed open %s", time.Since(start))
	}
}

// serveAPI serves the backend API on loopback with the given settings and
// returns its address.
func serveAPI(t *testing.T, extra map[string]string) string {
	t.Helper()
	vars := map[string]string{"EXECUTOR": "process", "STORAGE_BUCKET": "chaox", "CALLBACK_SECRET": "shh"}
	for k, v := range extra {
		vars[k] = v
	}
	cfg, err := config.LoadFrom(func(k string) (string, bool) { v, ok := vars[k]; return v, ok })
	if err != nil {
		t.Fatal(err)
	}
	s := NewServer(cfg, runs.NewManager(t.Context(), cfg, nil, nil, nil, nil), nil)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := s.Server()
	go func() { _ = srv.Serve(s.Listen(l)) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l.Addr().String()
}

// The API port, like the worker port, holds only a few connections per
// address; the rest are closed before anything is read.
func TestAPICapsConnectionsPerAddress(t *testing.T) {
	addr := serveAPI(t, map[string]string{"API_MAX_CONNS_PER_IP": "2"})
	var conns []net.Conn
	for i := 0; i < 6; i++ {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
	}
	open := 0
	for _, c := range conns {
		_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		_, err := c.Read(make([]byte, 1))
		if ne, ok := err.(net.Error); ok && ne.Timeout() {
			open++
		}
	}
	if open != 2 {
		t.Fatalf("%d connections stayed open, want 2", open)
	}
	for _, c := range conns {
		c.Close()
	}
	time.Sleep(100 * time.Millisecond)
	resp, err := http.Get("http://" + addr + "/run/run-x")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after closing, a new request: %d", resp.StatusCode)
	}
}

func TestAPIRefusesLargeHeaders(t *testing.T) {
	addr := serveAPI(t, nil)
	req, _ := http.NewRequest("GET", "http://"+addr+"/run/run-x", nil)
	req.Header.Set("X-Padding", strings.Repeat("a", 24<<10))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("24 KiB of headers: %d", resp.StatusCode)
	}
}

// A request that looks signed but stalls its body is cut off at the body
// deadline, and its connection closed.
func TestAPICutsOffStalledBodies(t *testing.T) {
	old := apiBodyTime
	apiBodyTime = 300 * time.Millisecond
	t.Cleanup(func() { apiBodyTime = old })
	addr := serveAPI(t, nil)
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	start := time.Now()
	fmt.Fprintf(c, "POST /run HTTP/1.1\r\nHost: x\r\nX-Chaox-Timestamp: %d\r\nX-Chaox-Signature: %s\r\n"+
		"Content-Length: 1048576\r\n\r\n{", time.Now().Unix(), strings.Repeat("a", 64))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(c)
	if line, _ := r.ReadString('\n'); !strings.Contains(line, "408") {
		t.Fatalf("answer: %q", line)
	}
	_, _ = io.Copy(io.Discard, r) // until the server closes
	if time.Since(start) > 3*time.Second {
		t.Fatalf("the connection stayed open %s", time.Since(start))
	}
}

// A check's (or run's) data files (C16) reach its worker through the data
// route: its own files only, after its input, exactly as stored; one gone from
// storage is 404.
func TestWorkerGetsItsDataFilesFromStorage(t *testing.T) {
	e := setup(t, nil)
	content := []byte("name,pop\nA,1\n")
	put := func(b []byte) map[string]any {
		sum := sha256.Sum256(b)
		key := "simulations/3f2504e0-4f89-11d3-9a0c-0305e82c3301/data/" + hex.EncodeToString(sum[:])
		_ = e.mem.Put(t.Context(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: key}, bytes.NewReader(b), int64(len(b)), "")
		return map[string]any{"size": len(b), "sha256": hex.EncodeToString(sum[:]), "key": key}
	}
	cities, empty, gone := put(content), put(nil), put([]byte("deleted meanwhile"))
	cities["name"], empty["name"], gone["name"] = "cities.csv", "empty.txt", "gone.csv"
	e.mem.Delete(t.Context(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: gone["key"].(string)})

	code, body := e.do(t, "POST", "/check", map[string]any{
		"checkId": checkID, "source": "data", "data": []any{cities, empty, gone},
	}, true)
	var res struct{ Data map[string]string }
	if code != http.StatusOK || json.Unmarshal(body, &res) != nil {
		t.Fatalf("check: %d %s", code, body)
	}
	want := map[string]string{
		"cities.csv": "200 application/octet-stream 13 name,pop\nA,1\n",
		"empty.txt":  "200 application/octet-stream 0 ",
		"refusals":   "",
	}
	for name, w := range want {
		if res.Data[name] != w {
			t.Errorf("%s: %q, want %q", name, res.Data[name], w)
		}
	}
	if !strings.HasPrefix(res.Data["gone.csv"], "404 ") || strings.Contains(res.Data["gone.csv"], "s3://") {
		t.Errorf("gone.csv: %q", res.Data["gone.csv"])
	}
}

// slowStore streams its objects a chunk at a time, pausing between chunks.
type slowStore struct {
	*objstore.MemoryStore
	chunk int
	pause time.Duration
}

func (s *slowStore) Get(ctx context.Context, u objstore.URI, w io.Writer) error {
	var buf bytes.Buffer
	if err := s.MemoryStore.Get(ctx, u, &buf); err != nil {
		return err
	}
	for b := buf.Bytes(); len(b) > 0; {
		n := min(s.chunk, len(b))
		if _, err := w.Write(b[:n]); err != nil {
			return err
		}
		b = b[n:]
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(s.pause):
		}
	}
	return nil
}

// A data file that takes longer than the small-body deadline to stream still
// arrives whole: the route's deadlines follow the file's size, not the small
// bodies' (a bodyless GET's background read timing out used to cancel it).
func TestDataFilesOutlastTheSmallBodyDeadline(t *testing.T) {
	old := smallBodyTime
	smallBodyTime = 300 * time.Millisecond
	t.Cleanup(func() { smallBodyTime = old })
	mem := objstore.NewMemoryStore()
	e := setupStore(t, nil, mem, &slowStore{MemoryStore: mem, chunk: 16 << 10, pause: 250 * time.Millisecond})
	content := bytes.Repeat([]byte("a"), 64<<10) // 4 chunks, about a second
	sum := sha256.Sum256(content)
	key := "simulations/3f2504e0-4f89-11d3-9a0c-0305e82c3301/data/" + hex.EncodeToString(sum[:])
	_ = mem.Put(t.Context(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: key}, bytes.NewReader(content), int64(len(content)), "")

	code, body := e.do(t, "POST", "/check", map[string]any{
		"checkId": checkID, "source": "data",
		"data": []any{map[string]any{"name": "slow.bin", "size": len(content), "sha256": hex.EncodeToString(sum[:]), "key": key}},
	}, true)
	var res struct{ Data map[string]string }
	if code != http.StatusOK || json.Unmarshal(body, &res) != nil {
		t.Fatalf("check: %d %s", code, body)
	}
	if want := "200 application/octet-stream 65536 " + string(content); res.Data["slow.bin"] != want {
		got := res.Data["slow.bin"]
		t.Fatalf("slow.bin arrived as %d characters (%.40q…), want %d", len(got), got, len(want))
	}
}

// deadlines keeps what a handler sets on its connection.
type deadlines struct {
	*httptest.ResponseRecorder
	read, write time.Time
}

func (d *deadlines) SetReadDeadline(t time.Time) error  { d.read = t; return nil }
func (d *deadlines) SetWriteDeadline(t time.Time) error { d.write = t; return nil }

// An upload may take as long as its size needs at the slowest rate, and its answer comes after that: a server that
// stops writing before would lose the answer to every large file on a slow connection.
func TestAnUploadsAnswerHasTimeAfterItsBody(t *testing.T) {
	ws, _ := workerServer(t)
	for _, size := range []int64{1, 512 << 20} {
		req := httptest.NewRequest("PUT", "/v1/tasks/run-x/files/metrics.csv", strings.NewReader("x"))
		req.ContentLength = size
		w := &deadlines{ResponseRecorder: httptest.NewRecorder()}
		ws.handleUpload(w, req)
		if left := w.write.Sub(w.read); left < time.Minute || w.write.Before(time.Now().Add(workerWriteTime-time.Second)) {
			t.Errorf("%d bytes: the body may take until %s, the answer until %s", size, w.read, w.write)
		}
	}
}

// The data route reads nothing and answers 401 without a task's token.
func TestDataRouteNeedsTheTasksToken(t *testing.T) {
	ws, _ := workerServer(t)
	req := httptest.NewRequest("GET", "/v1/tasks/run-x/data/a.csv", nil)
	req.Header.Set("Authorization", "Bearer cxr_guess")
	rec := httptest.NewRecorder()
	ws.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET data without a token: %d", rec.Code)
	}
}
