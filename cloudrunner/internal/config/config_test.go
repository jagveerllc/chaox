package config

import (
	"strings"
	"testing"
	"time"
)

// lookup serves m, plus a CALLBACK_SECRET and STORAGE_BUCKET unless m sets
// them (even empty).
func lookup(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) {
		v, ok := m[k]
		if !ok && k == "CALLBACK_SECRET" {
			return "test-secret", true
		}
		if !ok && k == "STORAGE_BUCKET" {
			return "chaox", true
		}
		return v, ok
	}
}

func kube(extra map[string]string) map[string]string {
	m := map[string]string{"JOB_IMAGE": "ghcr.io/example/chaox-runtime:1.0.0", "POD_IP": "10.1.2.3"}
	for k, v := range extra {
		m[k] = v
	}
	return m
}

func TestRequiredSettings(t *testing.T) {
	for _, tc := range []struct {
		env  map[string]string
		want string
	}{
		{map[string]string{"EXECUTOR": "process", "CALLBACK_SECRET": ""}, "CALLBACK_SECRET is required"},
		{map[string]string{"EXECUTOR": "process", "STORAGE_BUCKET": ""}, "STORAGE_BUCKET is required"},
		{kube(map[string]string{"POD_IP": ""}), "WORKER_URL is required"},
	} {
		if _, err := LoadFrom(lookup(tc.env)); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%v: err = %v, want %q", tc.env, err, tc.want)
		}
	}
}

func TestKubernetesDefaults(t *testing.T) {
	cfg, err := LoadFrom(lookup(kube(nil)))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != "8083" || cfg.Executor.Kind != "kubernetes" || cfg.Executor.Kubernetes.TTLSecondsAfterFinished != 86400 {
		t.Fatalf("cfg = %+v", cfg)
	}
	want := map[string]Limits{
		KindCheck: {10 * time.Second, 512, 1000},
		KindQuick: {60 * time.Second, 1024, 1000},
		KindBatch: {time.Hour, 8192, 4000},
	}
	for kind, l := range want {
		if cfg.Limits[kind] != l {
			t.Errorf("%s limits = %+v, want %+v", kind, cfg.Limits[kind], l)
		}
	}
	if cfg.CheckTimeout != 20*time.Second || cfg.MaxConcurrentChecks != 4 || cfg.CheckTimePerHour != 10*time.Minute || cfg.MaxOutputBytes != 1<<30 ||
		cfg.StartAllowance != 2*time.Minute || cfg.CheckStartTimeout != 2*time.Minute || cfg.TokenTTL != 5*time.Minute {
		t.Fatalf("defaults = %+v", cfg)
	}
	if cfg.ShutdownDrain != time.Hour+7*time.Minute {
		t.Fatalf("drain = %s", cfg.ShutdownDrain)
	}
	// Workers reach this pod by IP, on all interfaces' worker port.
	if cfg.WorkerURL != "http://10.1.2.3:8081" || cfg.WorkerBind != "" || cfg.WorkerPort != "8081" {
		t.Fatalf("worker = %s %q %s", cfg.WorkerURL, cfg.WorkerBind, cfg.WorkerPort)
	}
	if strings.Join(cfg.WorkerCommand, " ") != "/opt/chaox/bin/python -I -m chaox_worker" {
		t.Fatalf("command = %v", cfg.WorkerCommand)
	}
	if cfg.CallbackBaseURL != "http://backend:8080/api" {
		t.Fatalf("callback base = %s", cfg.CallbackBaseURL)
	}
	if cfg.APIMaxConnsPerIP != 32 || cfg.APIMaxConns != 256 {
		t.Fatalf("API connection caps = %d/%d", cfg.APIMaxConnsPerIP, cfg.APIMaxConns)
	}
	// Data files (C16), as the backend's Data:MaxFiles and Data:MaxTotalBytes.
	if cfg.MaxDataFiles != 20 || cfg.MaxDataBytes != 100<<20 {
		t.Fatalf("data caps = %d files, %d bytes", cfg.MaxDataFiles, cfg.MaxDataBytes)
	}
	// Run pods: read-only image, tmpfs /tmp, room for the recording and the
	// data files (1024 + 100 + 256 Mi), no runtime class unless asked.
	k := cfg.Executor.Kubernetes
	if !k.ReadOnlyRootFilesystem || k.TmpSizeLimit != "64Mi" || k.WorkspaceSizeLimit != "1380Mi" || k.RuntimeClassName != "" {
		t.Fatalf("kubernetes = %+v", k)
	}
}

func TestOverrides(t *testing.T) {
	cfg, err := LoadFrom(lookup(kube(map[string]string{
		"POD_IP":                   "fd00::5",
		"JOB_RUNTIME_CLASS_NAME":   "gvisor",
		"JOB_TMP_SIZE_MB":          "32",
		"RUN_MAX_OUTPUT_MB":        "100",
		"QUICK_TIME_LIMIT_SECONDS": "30", "QUICK_MEMORY_MB": "768", "QUICK_CPU_MILLICORES": "500",
		"CHECK_TIMEOUT_SECONDS": "15", "MAX_CONCURRENT_CHECKS": "8", "CHECK_MINUTES_PER_HOUR": "0", "RUN_TOKEN_TTL_SECONDS": "60",
		"JOB_START_ALLOWANCE_SECONDS": "30", "SHUTDOWN_DRAIN_SECONDS": "0",
		"MAX_DATA_FILES": "5", "MAX_DATA_BYTES": "1",
	})))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.WorkerURL != "http://[fd00::5]:8081" {
		t.Fatalf("IPv6 worker URL = %s", cfg.WorkerURL)
	}
	if cfg.Limits[KindQuick] != (Limits{30 * time.Second, 768, 500}) || cfg.CheckTimeout != 15*time.Second ||
		cfg.MaxConcurrentChecks != 8 || cfg.CheckTimePerHour != 0 || cfg.APIMaxConnsPerIP != 56 || cfg.TokenTTL != time.Minute || cfg.StartAllowance != 30*time.Second ||
		cfg.ShutdownDrain != 0 || cfg.MaxOutputBytes != 100<<20 || cfg.MaxDataFiles != 5 || cfg.MaxDataBytes != 1 {
		t.Fatalf("cfg = %+v", cfg)
	}
	// A byte of data rounds up to a MiB of room.
	k := cfg.Executor.Kubernetes
	if k.RuntimeClassName != "gvisor" || k.TmpSizeLimit != "32Mi" || k.WorkspaceSizeLimit != "357Mi" {
		t.Fatalf("kubernetes = %+v", k)
	}
}

func TestProcessDefaults(t *testing.T) {
	cfg, err := LoadFrom(lookup(map[string]string{"EXECUTOR": "process", "S3_ACCESS_KEY_ID": "k", "S3_SECRET_ACCESS_KEY": "s"}))
	if err != nil {
		t.Fatal(err)
	}
	// Loopback only; no drain (process tasks die with the container).
	// A check may take CHECK_TIMEOUT_SECONDS to start when that is longer than the start allowance.
	if cfg.WorkerURL != "http://127.0.0.1:8081" || cfg.WorkerBind != "127.0.0.1" || cfg.ShutdownDrain != 0 ||
		cfg.StartAllowance != 10*time.Second || cfg.CheckStartTimeout != 20*time.Second {
		t.Fatalf("cfg = %+v", cfg)
	}
	// Tasks inherit no credentials from the service environment.
	for _, name := range cfg.Executor.Process.PassEnv {
		if strings.HasPrefix(name, "AWS") || strings.HasPrefix(name, "GOOGLE") || strings.HasPrefix(name, "S3") ||
			strings.HasPrefix(name, "CHAOX") || name == "CALLBACK_SECRET" {
			t.Fatalf("process tasks inherit %s", name)
		}
	}
}

func TestInvalidValues(t *testing.T) {
	for env, want := range map[string]string{
		"WORKER_URL=ftp://x":         "WORKER_URL must be an http(s) URL",
		"WORKER_URL=http://x:1/sub":  "WORKER_URL must be an http(s) URL",
		"WORKER_PORT=8083":           "WORKER_PORT must be a port number other than PORT",
		"WORKER_PORT=abc":            "WORKER_PORT must be a port number",
		"MAX_CONCURRENT_CHECKS=0":    "MAX_CONCURRENT_CHECKS",
		"RUN_TOKEN_TTL_SECONDS=1":    "RUN_TOKEN_TTL_SECONDS",
		"QUICK_MEMORY_MB=10":         "QUICK limits",
		"CHECK_TIME_LIMIT_SECONDS=0": "CHECK limits",
		"API_MAX_CONNS_PER_IP=0":     "API_MAX_CONNS_PER_IP",
		"API_MAX_CONNS=8":            "API_MAX_CONNS",
		"MAX_DATA_FILES=-1":          "MAX_DATA_FILES",
		"MAX_DATA_FILES=1001":        "MAX_DATA_FILES",
		"MAX_DATA_BYTES=-1":          "MAX_DATA_BYTES",
		"MAX_DATA_BYTES=99999999999": "MAX_DATA_BYTES",
	} {
		k, v, _ := strings.Cut(env, "=")
		_, err := LoadFrom(lookup(map[string]string{"EXECUTOR": "process", k: v}))
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err = %v, want %q", env, err, want)
		}
	}
}
