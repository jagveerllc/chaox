// Command cloudrunner checks and runs Python simulations in the runtime
// image, either as Kubernetes Jobs (EXECUTOR=kubernetes) or as local
// subprocesses (EXECUTOR=process). Run workers fetch their input from it and
// upload their recordings through it, with a one-time token per task; it
// writes the recordings to GCS or S3 and calls the backend back when each run
// ends.
package main

import (
	"context"
	"errors"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/chaox/cloudrunner/internal/api"
	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/runs"
	"github.com/chaox/shared/callback"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/objstore"
)

func main() {
	setUpLog(os.Stdout)

	// Process tasks run as this user: keep them out of this process's
	// environment (storage keys, the callback secret) and memory.
	if err := protectProcess(); err != nil {
		slog.Warn("could not make the process non-dumpable", "error", err)
	}

	cfg, err := config.Load()
	if err != nil {
		fatal("the settings are wrong", err)
	}
	// Collect garbage before the container's memory limit, not at OOM.
	if limit := setMemoryLimit(); limit > 0 {
		log.Printf("memory limit %d MiB (GOMEMLIMIT from the container's limit)", limit>>20)
	}
	runExec, err := cfg.Executor.New(os.Stderr)
	if err != nil {
		fatal("the executor can't start", err)
	}
	checkExec := runExec
	if runExec.Kind() == executor.KindProcess {
		// Checks get their own slots, so they never wait behind long runs, and
		// as many for those that only read code.
		settings := cfg.Executor
		settings.Process.MaxConcurrent = 2 * cfg.MaxConcurrentChecks
		if checkExec, err = settings.New(os.Stderr); err != nil {
			fatal("the executor can't start", err)
		}
		slog.Warn("EXECUTOR=process is not a sandbox: simulations run as this container's user; use it only for trusted users")
	} else if cfg.RuntimeClassName == "" {
		slog.Warn("JOB_RUNTIME_CLASS_NAME is empty: run pods execute untrusted Python on the node's default runtime; a sandboxed runtime such as gVisor is recommended")
	}
	store := objstore.New(cfg.Storage)
	defer store.Close()
	log.Printf("version %s, executor %s, storage %s (bucket %q), workers reach %s",
		cfg.Version, runExec.Kind(), cfg.Storage.Provider, cfg.Storage.Bucket, cfg.WorkerURL)

	ctx, stop := context.WithCancel(context.Background())
	manager := runs.NewManager(ctx, cfg, runExec, checkExec, store, &callback.Sender{Secret: cfg.CallbackSecret})
	server := api.NewServer(cfg, manager, runExec)
	workers := api.NewWorkerServer(cfg, manager)
	errCh := make(chan error, 2)
	go func() { errCh <- server.Start() }()
	go func() { errCh <- workers.Start() }()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	select {
	case s := <-sig:
		log.Printf("received %v, shutting down", s)
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fatal("the server stopped", err)
		}
	}

	// Refuse new tasks (readiness turns 503), let running ones finish and
	// report: their workers talk to this process only.
	manager.Drain()
	if cfg.ShutdownDrain > 0 {
		log.Printf("waiting up to %s for running tasks", cfg.ShutdownDrain)
		drainCtx, cancelDrain := context.WithTimeout(context.Background(), cfg.ShutdownDrain)
		go func() {
			select {
			case <-sig: // a second signal stops waiting
				cancelDrain()
			case <-drainCtx.Done():
			}
		}()
		manager.WaitIdle(drainCtx)
		cancelDrain()
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for _, s := range []interface{ Shutdown(context.Context) error }{server, workers} {
		if err := s.Shutdown(shutdownCtx); err != nil {
			slog.Warn("shutdown", "error", err)
		}
	}
	stop()
	_ = runExec.Close()
	if checkExec != runExec {
		_ = checkExec.Close()
	}
	manager.Wait()
}
