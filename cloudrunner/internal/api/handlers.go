// Package api serves the cloudrunner's two HTTP listeners: the API the
// backend calls (C10, every request signed, see docs/CONTRACTS.md), and the
// worker API that run pods and processes call with their task token.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"math"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/cloudrunner/internal/runs"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/requestauth"
)

// maxRequestBytes bounds the backend's request bodies: 256 KiB of source
// even if JSON escapes every character, plus params.
const maxRequestBytes = 2 << 20

// The API port's limits. A signature covers the body, so a request whose
// headers look signed has its body read before it can be refused. These
// bound what such requests can hold: apiBodySlots bodies of maxRequestBytes
// at once, each read within apiBodyTime, on at most API_MAX_CONNS_PER_IP
// connections per address (API_MAX_CONNS in all).
const (
	apiHeaderBytes = 16 << 10 // the backend sends a signature and a few headers
	apiHeaderTime  = 5 * time.Second
	apiBodySlots   = 16
)

// apiBodyTime is the read deadline for a request body (tests shorten it).
var apiBodyTime = 10 * time.Second

// Server is the cloudrunner's backend-facing HTTP server.
type Server struct {
	cfg        *config.Config
	runs       *runs.Manager
	exec       executor.Executor
	httpServer *http.Server
}

// NewServer wires the handlers.
func NewServer(cfg *config.Config, manager *runs.Manager, exec executor.Executor) *Server {
	return &Server{cfg: cfg, runs: manager, exec: exec}
}

// Handler returns the routed, logged handler. Every request except the
// health checks must be signed by the backend (requestauth), so no one else
// can start, read or cancel runs.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /health/live", s.handleLive)
	mux.HandleFunc("GET /health/ready", s.handleReady)
	mux.HandleFunc("POST /check", s.handleCheck)
	mux.HandleFunc("POST /run", s.handleCreate)
	mux.HandleFunc("GET /run/{id}", s.handleStatus)
	mux.HandleFunc("DELETE /run/{id}", s.handleCancel)
	verifier := &requestauth.Verifier{
		Secret: s.cfg.CallbackSecret, MaxBody: maxRequestBytes, Error: writeError,
		BodySlots: apiBodySlots, BodyTimeout: apiBodyTime,
	}
	return loggingMiddleware(verifier.Wrap(mux))
}

// Server returns the configured API server (tests serve it themselves).
func (s *Server) Server() *http.Server {
	return &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: apiHeaderTime,
		MaxHeaderBytes:    apiHeaderBytes,
		ReadTimeout:       30 * time.Second,
		// POST /check waits for the check to start, then for its result.
		WriteTimeout: s.cfg.CheckStartTimeout + s.cfg.CheckTimeout + 30*time.Second,
		IdleTimeout:  120 * time.Second,
	}
}

// Listen wraps l with the per-address and total connection caps.
func (s *Server) Listen(l net.Listener) net.Listener {
	return newLimitListener(l, s.cfg.APIMaxConnsPerIP, s.cfg.APIMaxConns)
}

// Start listens on PORT.
func (s *Server) Start() error {
	l, err := net.Listen("tcp", ":"+s.cfg.Port)
	if err != nil {
		return err
	}
	s.httpServer = s.Server()
	log.Printf("cloudrunner API listening on :%s (at most %d connections per address)", s.cfg.Port, s.cfg.APIMaxConnsPerIP)
	return s.httpServer.Serve(s.Listen(l))
}

// Shutdown drains in-flight requests.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.httpServer == nil {
		return nil
	}
	return s.httpServer.Shutdown(ctx)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, models.HealthResponse{
		Status:     "healthy",
		Version:    s.cfg.Version,
		Timestamp:  time.Now().UTC(),
		Executor:   s.exec.Kind(),
		Storage:    s.cfg.Storage.Provider,
		Kubernetes: s.exec.Kind() == executor.KindKubernetes && s.exec.Healthy(r.Context()) == nil,
	})
}

func (s *Server) handleLive(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	if !s.runs.Ready() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "draining"})
		return
	}
	if err := s.exec.Healthy(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable", "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// decode reads a JSON body (the verifier already capped its size).
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, http.StatusRequestEntityTooLarge, "Request body too large")
		} else {
			writeError(w, http.StatusBadRequest, "Invalid request body: "+err.Error())
		}
		return false
	}
	return true
}

// writeManagerError maps the manager's errors to status codes.
func writeManagerError(w http.ResponseWriter, what string, err error) {
	var reqErr *runs.RequestError
	var used *runs.CheckTimeError
	switch {
	case errors.As(err, &reqErr):
		writeError(w, http.StatusBadRequest, reqErr.Msg)
	case errors.Is(err, runs.ErrExists):
		writeError(w, http.StatusConflict, "A "+what+" with this id is already running or recently finished")
	case errors.Is(err, runs.ErrTooManyChecks):
		writeError(w, http.StatusTooManyRequests, "Too many checks are running, try again in a moment")
	case errors.As(err, &used):
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(used.Wait.Seconds()))))
		writeErrorCode(w, http.StatusTooManyRequests, CodeCheckTimeUsed, "This person's checks used up their time, try again later")
	case errors.Is(err, runs.ErrCheckTimeout):
		writeError(w, http.StatusGatewayTimeout, "The check did not finish in time")
	case errors.Is(err, runs.ErrCheckNotStarted):
		writeErrorCode(w, http.StatusServiceUnavailable, CodeCheckNotStarted,
			"The check could not start in time (no room for it yet), try again in a minute")
	case errors.Is(err, runs.ErrDraining):
		writeError(w, http.StatusServiceUnavailable, "The cloudrunner is shutting down, try again")
	case errors.Is(err, executor.ErrQueueFull):
		writeError(w, http.StatusServiceUnavailable, "The run queue is full, try again later")
	case errors.Is(err, runs.ErrNotFound):
		writeError(w, http.StatusNotFound, "Run not found")
	case errors.Is(err, context.Canceled):
		writeError(w, http.StatusServiceUnavailable, "The request was cancelled")
	default:
		slog.Error("could not start a "+what, "error", err)
		writeError(w, http.StatusInternalServerError, "The "+what+" could not be started")
	}
}

func (s *Server) handleCheck(w http.ResponseWriter, r *http.Request) {
	var req models.CheckRequest
	if !decode(w, r, &req) {
		return
	}
	result, err := s.runs.Check(r.Context(), req)
	if err != nil {
		writeManagerError(w, "check", err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(result)
}

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req models.RunRequest
	if !decode(w, r, &req) {
		return
	}
	resp, err := s.runs.SubmitRun(r.Context(), req)
	if err != nil {
		writeManagerError(w, "run", err)
		return
	}
	writeJSON(w, http.StatusAccepted, resp)
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	status, err := s.runs.Status(r.Context(), id)
	if errors.Is(err, runs.ErrNotFound) {
		writeError(w, http.StatusNotFound, "Run not found")
		return
	}
	if err != nil {
		slog.Warn("status failed", "run", id, "error", err)
		writeError(w, http.StatusBadGateway, "Could not read run status")
		return
	}
	writeJSON(w, http.StatusOK, status)
}

// handleCancel stops a run: 200 with its final RunStatus when this replica
// held it (canceled, with startedAt and durationSeconds if it had started, or
// how it ended first), 204 when it was stopped through the executor alone.
func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	final, err := s.runs.Cancel(r.Context(), id)
	if errors.Is(err, runs.ErrNotFound) {
		writeError(w, http.StatusNotFound, "Run not found")
		return
	}
	if err != nil {
		slog.Warn("cancel failed", "run", id, "error", err)
		writeError(w, http.StatusInternalServerError, "Failed to cancel run")
		return
	}
	if final == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, final)
}

// writeJSON answers data as JSON without HTML escaping, as the callbacks are
// sent (callback.Marshal): a run's status reads the same either way.
func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(data); err != nil {
		slog.Warn("encode response", "error", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, models.ErrorResponse{Error: message})
}

// CodeCheckNotStarted is the code of POST /check's 503 when the check's worker
// never started: the backend tells it from the cloudrunner's other 503s.
const CodeCheckNotStarted = "check-not-started"

// CodeCheckTimeUsed is the code of POST /check's 429 when the person's checks
// ran for CHECK_MINUTES_PER_HOUR: its other 429 has a place in a moment.
const CodeCheckTimeUsed = "check-time-used"

func writeErrorCode(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, models.ErrorResponse{Error: message, Code: code})
}

func loggingMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rw := &responseWriter{ResponseWriter: w, statusCode: http.StatusOK}
		next.ServeHTTP(rw, r)
		if r.URL.Path != "/health/live" && r.URL.Path != "/health/ready" {
			log.Printf("%s %s %d %v", r.Method, r.URL.Path, rw.statusCode, time.Since(start).Round(time.Millisecond))
		}
	})
}

type responseWriter struct {
	http.ResponseWriter
	statusCode int
}

func (rw *responseWriter) WriteHeader(code int) {
	rw.statusCode = code
	rw.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController reach the connection (the verifier
// sets body read deadlines through it).
func (rw *responseWriter) Unwrap() http.ResponseWriter { return rw.ResponseWriter }
