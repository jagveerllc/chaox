package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/cloudrunner/internal/runs"
	"github.com/chaox/cloudrunner/internal/tokens"
)

// maxWorkerJSON bounds the worker's small JSON bodies (progress, finish).
const maxWorkerJSON = 64 << 10

// Read deadlines on the worker port. Bodies are only read once the token is
// checked, and never slower than this: a small body gets smallBodyTime, an
// upload uploadBaseTime plus a second per uploadMinRate bytes.
const (
	workerHeaderTime = 5 * time.Second
	uploadBaseTime   = 30 * time.Second
	uploadMinRate    = 256 << 10
	// For an answer: longer than the slowest body of 64 MiB takes. A larger upload sets its own.
	workerWriteTime = uploadBaseTime + (64<<20/uploadMinRate)*time.Second + time.Minute
)

// smallBodyTime is a var so tests can shorten it.
var smallBodyTime = 15 * time.Second

// WorkerServer serves run workers on WORKER_PORT. Requests carry the task's
// token (Authorization: Bearer ...) and reach only that task. It has no other
// routes: the backend API is on another port, which run pods can't reach.
type WorkerServer struct {
	cfg        *config.Config
	runs       *runs.Manager
	httpServer *http.Server
}

// NewWorkerServer wires the worker handlers.
func NewWorkerServer(cfg *config.Config, manager *runs.Manager) *WorkerServer {
	return &WorkerServer{cfg: cfg, runs: manager}
}

// Handler returns the routed worker API. Every route checks the task's token
// before it reads a byte of the body.
func (s *WorkerServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/tasks/{task}/input", s.handleInput)
	mux.HandleFunc("POST /v1/tasks/{task}/progress", s.authorized(s.handleProgress))
	mux.HandleFunc("PUT /v1/tasks/{task}/files/{path...}", s.authorized(s.handleUpload))
	mux.HandleFunc("POST /v1/tasks/{task}/check-result", s.authorized(s.handleCheckResult))
	mux.HandleFunc("POST /v1/tasks/{task}/finish", s.authorized(s.handleFinish))
	mux.HandleFunc("POST /v1/tasks/{task}/llm", s.authorized(s.handleLLM))
	mux.HandleFunc("GET /v1/tasks/{task}/data/{name}", s.handleData)
	return loggingMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(smallBodyTime))
		mux.ServeHTTP(w, r)
	}))
}

// authorized refuses a request whose token doesn't open its task before the
// handler reads its body.
func (s *WorkerServer) authorized(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := s.runs.Authorize(r.PathValue("task"), token(r)); err != nil {
			writeWorkerError(w, err)
			return
		}
		next(w, r)
	}
}

// Server returns the configured worker server (tests serve it themselves).
func (s *WorkerServer) Server() *http.Server {
	return &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: workerHeaderTime,
		MaxHeaderBytes:    8 << 10, // a worker sends a token and a few headers
		WriteTimeout:      workerWriteTime,
		IdleTimeout:       30 * time.Second,
	}
}

// Listen wraps l with the per-address and total connection caps.
func (s *WorkerServer) Listen(l net.Listener) net.Listener {
	return newLimitListener(l, s.cfg.WorkerMaxConnsPerIP, s.cfg.WorkerMaxConns)
}

// Start listens on WORKER_BIND:WORKER_PORT.
func (s *WorkerServer) Start() error {
	addr := net.JoinHostPort(s.cfg.WorkerBind, s.cfg.WorkerPort)
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	s.httpServer = s.Server()
	log.Printf("cloudrunner worker API listening on %s (run workers use %s; at most %d connections per address)",
		addr, s.cfg.WorkerURL, s.cfg.WorkerMaxConnsPerIP)
	return s.httpServer.Serve(s.Listen(l))
}

// Shutdown drains in-flight requests.
func (s *WorkerServer) Shutdown(ctx context.Context) error {
	if s.httpServer == nil {
		return nil
	}
	return s.httpServer.Shutdown(ctx)
}

func token(r *http.Request) string { return tokens.FromHeader(r.Header.Get("Authorization")) }

// CodeAlreadyUploaded is the code of an upload's 409 when the file is stored.
// Its other 409s (still uploading, the recording is committed) have none.
const CodeAlreadyUploaded = "already-uploaded"

// writeWorkerError maps the manager's errors for workers.
func writeWorkerError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, runs.ErrUnauthorized):
		writeError(w, http.StatusUnauthorized, "invalid or expired task token")
	case errors.Is(err, runs.ErrAlreadyUploaded):
		// The one conflict a worker takes as success: an earlier attempt stored
		// the file and its answer was lost.
		writeErrorCode(w, http.StatusConflict, CodeAlreadyUploaded, err.Error())
	case errors.Is(err, runs.ErrConflict):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, runs.ErrTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
	case errors.Is(err, runs.ErrInvalidRecording):
		writeError(w, http.StatusUnprocessableEntity, err.Error())
	case errors.Is(err, runs.ErrBadUpload):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, runs.ErrBusy):
		writeError(w, http.StatusServiceUnavailable, err.Error())
	case errors.Is(err, runs.ErrLLMBusy):
		writeError(w, http.StatusTooManyRequests, err.Error())
	case errors.Is(err, runs.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	default:
		slog.Warn("worker request", "error", err)
		writeError(w, http.StatusBadGateway, "could not store the upload")
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, limit int64, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, http.StatusRequestEntityTooLarge, "body too large")
		} else {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
		}
		return false
	}
	return true
}

func (s *WorkerServer) handleInput(w http.ResponseWriter, r *http.Request) {
	input, err := s.runs.Input(r.PathValue("task"), token(r))
	if err != nil {
		writeWorkerError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(input)
}

func (s *WorkerServer) handleProgress(w http.ResponseWriter, r *http.Request) {
	var p models.WorkerProgress
	if !readJSON(w, r, maxWorkerJSON, &p) {
		return
	}
	if err := s.runs.Progress(r.PathValue("task"), token(r), p); err != nil {
		writeWorkerError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *WorkerServer) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength < 0 {
		writeError(w, http.StatusLengthRequired, "Content-Length is required")
		return
	}
	// Never read more than announced, or slower than uploadMinRate; Upload
	// checks the file's cap before reading. The time for the body starts once
	// the upload has a slot.
	rc := http.NewResponseController(w)
	allow := func() {
		forBody := uploadBaseTime + time.Duration(r.ContentLength/uploadMinRate)*time.Second
		_ = rc.SetReadDeadline(time.Now().Add(forBody))
		// The answer comes after the whole body, and after storage took it.
		_ = rc.SetWriteDeadline(time.Now().Add(max(forBody+time.Minute, workerWriteTime)))
	}
	allow()
	body := http.MaxBytesReader(w, r.Body, r.ContentLength)
	err := s.runs.Upload(r.Context(), r.PathValue("task"), token(r), r.PathValue("path"), r.ContentLength, body, allow)
	if err != nil {
		writeWorkerError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *WorkerServer) handleCheckResult(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, runs.MaxCheckResultBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeError(w, http.StatusRequestEntityTooLarge, "the check result is too large")
		return
	}
	if err := s.runs.CheckResult(r.PathValue("task"), token(r), body); err != nil {
		writeWorkerError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *WorkerServer) handleFinish(w http.ResponseWriter, r *http.Request) {
	var f models.WorkerFinish
	if !readJSON(w, r, maxWorkerJSON, &f) {
		return
	}
	if err := s.runs.Finish(r.PathValue("task"), token(r), f); err != nil {
		writeWorkerError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleData streams one of the task's data files (C16) from storage. Only
// the task's own files, by name, after its input was fetched; the body is
// exactly the file's size. Storage errors are logged, not passed on.
func (s *WorkerServer) handleData(w http.ResponseWriter, r *http.Request) {
	file := r.PathValue("name")
	if !runs.ValidDataName(file) {
		writeError(w, http.StatusNotFound, "not a data file")
		return
	}
	u, size, err := s.runs.DataFile(r.PathValue("task"), token(r), file)
	if err != nil {
		writeWorkerError(w, err)
		return
	}
	// A long transfer at a slow rate is fine, a stalled one isn't. The read
	// deadline moves too: net/http reads a bodyless request's connection in the
	// background, and that read timing out would cancel r.Context() mid-copy.
	deadline := time.Now().Add(uploadBaseTime + time.Duration(size/uploadMinRate)*time.Second)
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(deadline)
	_ = rc.SetReadDeadline(deadline)
	lazy := &lazyHeaders{w: w, size: size}
	err = s.runs.SendData(r.Context(), u, size, lazy)
	switch {
	case err == nil && !lazy.started:
		lazy.start() // an empty file
	case err != nil && !lazy.started:
		if errors.Is(err, runs.ErrNotFound) {
			slog.Warn("data file", "task", r.PathValue("task"), "file", file, "error", err)
			writeError(w, http.StatusNotFound, "the data file is no longer in storage")
			return
		}
		slog.Warn("data file", "task", r.PathValue("task"), "file", file, "error", err)
		writeError(w, http.StatusBadGateway, "the data file could not be read from storage")
	case err != nil:
		// Mid-body: the response is cut short of its Content-Length, which the worker sees.
		slog.Warn("data file cut short", "task", r.PathValue("task"), "file", file, "error", err)
		panic(http.ErrAbortHandler)
	}
}

// lazyHeaders sends 200 and the headers with the first byte, so an error
// before it can still get its own status.
type lazyHeaders struct {
	w       http.ResponseWriter
	size    int64
	started bool
}

func (l *lazyHeaders) start() {
	l.started = true
	h := l.w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Length", strconv.FormatInt(l.size, 10))
	h.Set("Cache-Control", "no-store")
	l.w.WriteHeader(http.StatusOK)
}

func (l *lazyHeaders) Write(p []byte) (int, error) {
	if !l.started {
		l.start()
	}
	return l.w.Write(p)
}

// handleLLM answers a run's batch of cx.llm() prompts (C18) through the API.
// The body is read within the worker port's small-body deadline and capped
// like the other routes; the answer may take as long as the model does.
func (s *WorkerServer) handleLLM(w http.ResponseWriter, r *http.Request) {
	var req models.LLMRequest
	if !readJSON(w, r, models.MaxLLMBodyBytes, &req) {
		return
	}
	if err := req.Validate(); err != nil {
		writeJSON(w, http.StatusBadRequest, models.LLMErrorResponse{Error: err.Error(), Code: models.LLMCodeInvalid})
		return
	}
	// The body is in; from here the connection only waits for the answer.
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(runs.LLMTimeout + time.Minute))
	answer, err := s.runs.LLM(r.Context(), r.PathValue("task"), token(r), req)
	var llmErr *runs.LLMError
	switch {
	case errors.As(err, &llmErr):
		writeJSON(w, llmErr.Status, models.LLMErrorResponse{Error: llmErr.Message, Code: llmErr.Code})
	case err != nil:
		writeWorkerError(w, err)
	default:
		writeJSON(w, http.StatusOK, answer)
	}
}
