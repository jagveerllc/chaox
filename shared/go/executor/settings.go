package executor

import (
	"io"
	"time"

	"github.com/chaox/shared/envconf"
)

// Defaults are the per-service defaults for SettingsFromEnv.
type Defaults struct {
	TTL           time.Duration // JOB_TTL_SECONDS
	MaxConcurrent int           // PROCESS_MAX_CONCURRENCY
	ManagedBy     string        // app.kubernetes.io/managed-by on Jobs
	PassEnv       []string      // the service variables process tasks inherit
}

// Settings selects and configures an executor, from these variables:
//
//	EXECUTOR                    kubernetes (default) | process
//	JOB_TTL_SECONDS             Job ttlSecondsAfterFinished / process status retention
//	JOB_NAMESPACE               default: the pod's own namespace
//	JOB_IMAGE                   required for kubernetes
//	JOB_IMAGE_PULL_POLICY       default IfNotPresent
//	JOB_IMAGE_PULL_SECRETS      comma-separated Secret names
//	JOB_SERVICE_ACCOUNT         default: the namespace's default account
//	PROCESS_MAX_CONCURRENCY     tasks run at once
//	PROCESS_MAX_QUEUED          tasks waiting for a slot (default 100)
//	PROCESS_WORK_DIR            scratch root (default the system temp dir)
//	PROCESS_KILL_GRACE_SECONDS  SIGTERM to SIGKILL delay (default 10)
type Settings struct {
	Kind       string
	Kubernetes KubernetesConfig
	Process    ProcessConfig
}

// SettingsFromEnv reads the executor variables; problems are recorded on r.
func SettingsFromEnv(r *envconf.Reader, d Defaults) Settings {
	kind := r.OneOf("EXECUTOR", KindKubernetes, KindKubernetes, KindProcess)
	ttl := r.Seconds("JOB_TTL_SECONDS", int(d.TTL/time.Second))
	s := Settings{
		Kind: kind,
		Kubernetes: KubernetesConfig{
			Namespace:               r.Str("JOB_NAMESPACE", ""),
			Image:                   r.Str("JOB_IMAGE", ""),
			ImagePullPolicy:         r.Str("JOB_IMAGE_PULL_POLICY", "IfNotPresent"),
			ImagePullSecrets:        r.List("JOB_IMAGE_PULL_SECRETS"),
			ServiceAccount:          r.Str("JOB_SERVICE_ACCOUNT", ""),
			TTLSecondsAfterFinished: int32(ttl / time.Second),
			ManagedBy:               d.ManagedBy,
		},
		Process: ProcessConfig{
			MaxConcurrent: r.Int("PROCESS_MAX_CONCURRENCY", d.MaxConcurrent),
			MaxQueued:     r.Int("PROCESS_MAX_QUEUED", 100),
			WorkDir:       r.Str("PROCESS_WORK_DIR", ""),
			PassEnv:       d.PassEnv,
			Retention:     ttl,
			KillGrace:     r.Seconds("PROCESS_KILL_GRACE_SECONDS", 10),
		},
	}
	if kind == KindKubernetes && s.Kubernetes.Image == "" {
		r.Fail("JOB_IMAGE is required when EXECUTOR=kubernetes")
	}
	if s.Process.MaxConcurrent < 1 {
		r.Fail("PROCESS_MAX_CONCURRENCY must be at least 1")
	}
	if s.Process.MaxQueued < 0 {
		r.Fail("PROCESS_MAX_QUEUED must not be negative")
	}
	return s
}

// New builds the configured executor. output receives process task output.
func (s Settings) New(output io.Writer) (Executor, error) {
	if s.Kind == KindProcess {
		cfg := s.Process
		cfg.Output = output
		return NewProcess(cfg)
	}
	return NewKubernetes(s.Kubernetes)
}
