// Package config loads the cloudrunner's environment.
package config

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/chaox/shared/envconf"
	"github.com/chaox/shared/executor"
	"github.com/chaox/shared/objstore"
)

// Task kinds. A check is import + setup + one step; quick and batch are runs.
const (
	KindCheck = "check"
	KindQuick = "quick"
	KindBatch = "batch"
)

// Limits bound one kind of task. A run's request may ask for less; asking
// for more is capped at these values.
type Limits struct {
	TimeLimit     time.Duration
	MemoryMB      int
	CPUMillicores int
}

// Config is the cloudrunner configuration.
type Config struct {
	Port    string
	Version string

	Executor executor.Settings

	// Limits per kind (check, quick, batch).
	Limits map[string]Limits
	// CheckTimeout is how long POST /check waits for a result once the
	// check's worker started, before answering 504.
	CheckTimeout time.Duration
	// CheckStartTimeout is how long POST /check waits for the check's worker
	// to start (a pod's scheduling, maybe a new node, the image pull) before
	// answering 503: StartAllowance, or CheckTimeout if that is longer.
	CheckStartTimeout time.Duration
	// MaxConcurrentChecks is how many checks run code at once, at most half of
	// them for one person. As many more may only read code. The rest wait for a
	// place, and get 429 when that takes too long.
	MaxConcurrentChecks int
	// CheckTimePerHour is how long one person's checks may run in an hour, 429
	// after it. 0: no limit.
	CheckTimePerHour time.Duration
	// MaxOutputBytes caps what one run may upload (all its files together).
	MaxOutputBytes int64
	// MaxDataFiles and MaxDataBytes cap the data files (C16) one check or run
	// may get, in number and in bytes together; a request over them is
	// refused. Run pods' /workspace has room for MaxDataBytes on top of the
	// recording.
	MaxDataFiles int
	MaxDataBytes int64
	// StartAllowance is the time a task may take to start on its node (the
	// image pull) on top of its time limit, before its pod's deadline ends it.
	StartAllowance time.Duration
	// TokenTTL is how long after its deadline (time limit plus start
	// allowance) a task's token still works. Tokens are revoked as soon as
	// the task ends.
	TokenTTL time.Duration
	// ShutdownDrain is how long a stopping cloudrunner waits for its tasks
	// to finish (Kubernetes); process tasks die with the container.
	ShutdownDrain time.Duration

	// WorkerPort serves run workers (token authenticated); WorkerBind is the
	// address it listens on.
	WorkerPort string
	WorkerBind string
	// WorkerURL is how run pods and processes reach WorkerPort: this pod's
	// own IP in Kubernetes, so each task talks to the replica that started
	// it, and needs no DNS.
	WorkerURL string
	// WorkerCommand starts the run worker in the runtime image.
	WorkerCommand []string
	// WorkerMaxConnsPerIP and WorkerMaxConns cap the worker port's open
	// connections per remote address and in all: a worker needs one or two,
	// and nobody may hold the port open to exhaust the cloudrunner.
	WorkerMaxConnsPerIP int
	WorkerMaxConns      int
	// MaxConcurrentUploads bounds the recording files stored at once (each may
	// buffer a storage part in memory); more wait.
	MaxConcurrentUploads int
	// APIMaxConnsPerIP and APIMaxConns cap the API port's open connections
	// per remote address and in all: the backend's replicas need a few each.
	APIMaxConnsPerIP int
	APIMaxConns      int

	// RuntimeClassName for run pods (for example gvisor). Empty: the
	// cluster's default runtime.
	RuntimeClassName string
	// TmpSizeMB sizes the tmpfs at /tmp in run pods.
	TmpSizeMB int

	// CallbackBaseURL prefixes relative callbackUrl values (it ends in
	// /api); absolute ones must have its origin.
	CallbackBaseURL string
	// CallbackSecret signs callbacks and authenticates the backend's
	// requests (docs/CONTRACTS.md). Required. Never passed to tasks.
	CallbackSecret string

	Storage objstore.Config
}

// DefaultWorkerCommand runs the worker installed in the runtime image, in
// Python's isolated mode (no PYTHON* variables, no user site, no current
// directory on sys.path).
var DefaultWorkerCommand = []string{"/opt/chaox/bin/python", "-I", "-m", "chaox_worker"}

// PassEnv is all a process task inherits from the cloudrunner: run code needs
// no cloud credentials, and storage keys stay with the cloudrunner.
var PassEnv = []string{"PATH", "LANG", "LC_ALL", "TZ"}

// Load reads the process environment.
func Load() (*Config, error) { return LoadFrom(os.LookupEnv) }

// LoadFrom reads configuration through lookup and validates it.
func LoadFrom(lookup func(string) (string, bool)) (*Config, error) {
	r := &envconf.Reader{Lookup: lookup}
	storage, err := objstore.ConfigFromLookup(lookup)
	r.Add(err)
	exec := executor.SettingsFromEnv(r, executor.Defaults{
		TTL:           24 * time.Hour,
		MaxConcurrent: 2,
		ManagedBy:     "chaox-cloudrunner",
		PassEnv:       PassEnv,
	})
	kube := exec.Kind == executor.KindKubernetes
	cfg := &Config{
		Port:     r.Str("PORT", "8083"), // images set PORT=8080
		Version:  r.Str("VERSION", "dev"),
		Executor: exec,
		Limits: map[string]Limits{
			KindCheck: limits(r, "CHECK", 10, 512, 1000),
			KindQuick: limits(r, "QUICK", 60, 1024, 1000),
			KindBatch: limits(r, "BATCH", 3600, 8192, 4000),
		},
		CheckTimeout:        r.Seconds("CHECK_TIMEOUT_SECONDS", 20),
		MaxConcurrentChecks: r.Int("MAX_CONCURRENT_CHECKS", 4),
		CheckTimePerHour:    time.Duration(r.Int("CHECK_MINUTES_PER_HOUR", 10)) * time.Minute,
		MaxOutputBytes:      int64(r.Int("RUN_MAX_OUTPUT_MB", 1024)) << 20,
		MaxDataFiles:        r.Int("MAX_DATA_FILES", 20),
		MaxDataBytes:        int64(r.Int("MAX_DATA_BYTES", 100<<20)),
		StartAllowance:      r.Seconds("JOB_START_ALLOWANCE_SECONDS", map[bool]int{true: 120, false: 10}[kube]),
		TokenTTL:            r.Seconds("RUN_TOKEN_TTL_SECONDS", 300),
		WorkerPort:          r.Str("WORKER_PORT", "8081"),
		WorkerBind:          r.Str("WORKER_BIND", map[bool]string{true: "", false: "127.0.0.1"}[kube]),
		WorkerURL:           strings.TrimRight(r.Str("WORKER_URL", ""), "/"),
		WorkerCommand:       strings.Fields(r.Str("WORKER_COMMAND", strings.Join(DefaultWorkerCommand, " "))),
		RuntimeClassName:    r.Str("JOB_RUNTIME_CLASS_NAME", ""),
		TmpSizeMB:           r.Int("JOB_TMP_SIZE_MB", 64),
		CallbackBaseURL:     strings.TrimRight(r.Str("CALLBACK_BASE_URL", "http://backend:8080/api"), "/"),
		CallbackSecret:      r.Str("CALLBACK_SECRET", ""),
		Storage:             storage,
	}
	// Run pods: a sandboxed runtime when configured, a read-only image, a
	// small tmpfs /tmp, and room in /workspace for the recording and the data
	// files (on the node's disk, not in memory).
	k := &cfg.Executor.Kubernetes
	k.RuntimeClassName = cfg.RuntimeClassName
	k.ReadOnlyRootFilesystem = true
	k.TmpSizeLimit = fmt.Sprintf("%dMi", cfg.TmpSizeMB)
	k.WorkspaceSizeLimit = fmt.Sprintf("%dMi", cfg.MaxOutputBytes>>20+(cfg.MaxDataBytes+1<<20-1)>>20+256)

	// Process tasks all connect from loopback: room for each task (runs, checks
	// and those that only read) to have two connections open.
	perIP := 4
	if !kube {
		perIP = 2*(cfg.Executor.Process.MaxConcurrent+2*cfg.MaxConcurrentChecks) + 2
	}
	cfg.WorkerMaxConnsPerIP = r.Int("WORKER_MAX_CONNS_PER_IP", perIP)
	cfg.WorkerMaxConns = r.Int("WORKER_MAX_CONNS", 512)
	cfg.MaxConcurrentUploads = r.Int("MAX_CONCURRENT_UPLOADS", 8)
	if cfg.WorkerMaxConnsPerIP < 1 || cfg.WorkerMaxConns < cfg.WorkerMaxConnsPerIP {
		r.Fail("WORKER_MAX_CONNS_PER_IP must be at least 1 and WORKER_MAX_CONNS at least as large")
	}
	if cfg.MaxConcurrentUploads < 1 {
		r.Fail("MAX_CONCURRENT_UPLOADS must be at least 1")
	}
	// A check holds its connection while it runs or waits for a place: room for
	// all of them (6 for each place) and for other requests.
	cfg.APIMaxConnsPerIP = r.Int("API_MAX_CONNS_PER_IP", max(32, 6*cfg.MaxConcurrentChecks+8))
	cfg.APIMaxConns = r.Int("API_MAX_CONNS", max(256, cfg.APIMaxConnsPerIP))
	if cfg.APIMaxConnsPerIP < 1 || cfg.APIMaxConns < cfg.APIMaxConnsPerIP {
		r.Fail("API_MAX_CONNS_PER_IP must be at least 1 and API_MAX_CONNS at least as large")
	}

	batch := cfg.Limits[KindBatch]
	cfg.ShutdownDrain = r.Seconds("SHUTDOWN_DRAIN_SECONDS",
		map[bool]int{true: int((batch.TimeLimit + cfg.StartAllowance + cfg.TokenTTL) / time.Second), false: 0}[kube])

	if cfg.CallbackSecret == "" {
		r.Fail("CALLBACK_SECRET is required: the backend signs its requests to the cloudrunner with it, and the cloudrunner signs its callbacks")
	}
	if storage.Bucket == "" {
		r.Fail("STORAGE_BUCKET is required: the cloudrunner writes run recordings there")
	}
	if cfg.MaxConcurrentChecks < 1 {
		r.Fail("MAX_CONCURRENT_CHECKS must be at least 1")
	}
	if cfg.CheckTimePerHour < 0 || cfg.CheckTimePerHour > time.Hour {
		r.Fail("CHECK_MINUTES_PER_HOUR must be 0 (no limit) to 60")
	}
	if cfg.CheckTimeout <= 0 {
		r.Fail("CHECK_TIMEOUT_SECONDS must be at least 1")
	}
	cfg.CheckStartTimeout = max(cfg.StartAllowance, cfg.CheckTimeout)
	if cfg.MaxOutputBytes < 1<<20 {
		r.Fail("RUN_MAX_OUTPUT_MB must be at least 1")
	}
	if cfg.MaxDataFiles < 0 || cfg.MaxDataFiles > 1000 {
		r.Fail("MAX_DATA_FILES must be 0 to 1000")
	}
	if cfg.MaxDataBytes < 0 || cfg.MaxDataBytes > 10<<30 {
		r.Fail("MAX_DATA_BYTES must be 0 to 10737418240 (10 GiB)")
	}
	if cfg.TokenTTL < 10*time.Second {
		r.Fail("RUN_TOKEN_TTL_SECONDS must be at least 10")
	}
	if cfg.TmpSizeMB < 1 {
		r.Fail("JOB_TMP_SIZE_MB must be at least 1")
	}
	if len(cfg.WorkerCommand) == 0 {
		r.Fail("WORKER_COMMAND must not be empty")
	}
	if p, err := strconv.Atoi(cfg.WorkerPort); err != nil || p < 1 || p > 65535 || cfg.WorkerPort == cfg.Port {
		r.Fail("WORKER_PORT must be a port number other than PORT")
	}
	if cfg.WorkerURL == "" {
		cfg.WorkerURL = defaultWorkerURL(lookup, kube, cfg.WorkerPort)
	}
	if u, err := url.Parse(cfg.WorkerURL); cfg.WorkerURL == "" {
		r.Fail("WORKER_URL is required when POD_IP is unknown: set it, or POD_IP from the downward API")
	} else if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || u.Path != "" {
		r.Fail("WORKER_URL must be an http(s) URL without a path, such as http://10.0.0.5:8081")
	}
	for _, kind := range []string{KindCheck, KindQuick, KindBatch} {
		l := cfg.Limits[kind]
		if l.TimeLimit < time.Second || l.MemoryMB < 64 || l.CPUMillicores < 100 {
			r.Fail("%s limits: the time limit must be at least 1 s, memory at least 64 MB and CPU at least 100 millicores", strings.ToUpper(kind))
		}
	}
	return cfg, r.Err()
}

func limits(r *envconf.Reader, prefix string, seconds, memoryMB, millicores int) Limits {
	return Limits{
		TimeLimit:     r.Seconds(prefix+"_TIME_LIMIT_SECONDS", seconds),
		MemoryMB:      r.Int(prefix+"_MEMORY_MB", memoryMB),
		CPUMillicores: r.Int(prefix+"_CPU_MILLICORES", millicores),
	}
}

// defaultWorkerURL is this pod's IP in Kubernetes (POD_IP, from the downward
// API) and loopback for the process executor.
func defaultWorkerURL(lookup func(string) (string, bool), kube bool, port string) string {
	host := "127.0.0.1"
	if kube {
		ip, _ := lookup("POD_IP")
		if net.ParseIP(strings.TrimSpace(ip)) == nil {
			return ""
		}
		host = strings.TrimSpace(ip)
	}
	return fmt.Sprintf("http://%s", net.JoinHostPort(host, port))
}
