package executor

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chaox/shared/envconf"
)

func readerFor(m map[string]string) *envconf.Reader {
	return &envconf.Reader{Lookup: func(k string) (string, bool) { v, ok := m[k]; return v, ok }}
}

func TestSettingsFromEnvKubernetes(t *testing.T) {
	r := readerFor(map[string]string{
		"JOB_NAMESPACE":          "chaox-runs",
		"JOB_IMAGE":              "ghcr.io/example/chaox-runtime:1.2.3",
		"JOB_IMAGE_PULL_SECRETS": "ghcr,other",
		"JOB_SERVICE_ACCOUNT":    "chaox-run-job-prod",
		"JOB_TTL_SECONDS":        "120",
	})
	s := SettingsFromEnv(r, Defaults{TTL: time.Hour, MaxConcurrent: 2, ManagedBy: "chaox-cloudrunner"})
	if err := r.Err(); err != nil {
		t.Fatal(err)
	}
	k := s.Kubernetes
	if s.Kind != KindKubernetes || k.Namespace != "chaox-runs" || k.ServiceAccount != "chaox-run-job-prod" ||
		k.TTLSecondsAfterFinished != 120 || len(k.ImagePullSecrets) != 2 ||
		k.ManagedBy != "chaox-cloudrunner" || k.ImagePullPolicy != "IfNotPresent" {
		t.Fatalf("kubernetes settings = %+v", k)
	}
}

func TestSettingsFromEnvProcess(t *testing.T) {
	r := readerFor(map[string]string{"EXECUTOR": "process"})
	s := SettingsFromEnv(r, Defaults{TTL: time.Hour, MaxConcurrent: 3, PassEnv: []string{"PATH"}})
	if err := r.Err(); err != nil {
		t.Fatal(err)
	}
	if s.Kind != KindProcess || s.Process.MaxConcurrent != 3 || s.Process.Retention != time.Hour ||
		!slices.Equal(s.Process.PassEnv, []string{"PATH"}) {
		t.Fatalf("process settings = %+v", s.Process)
	}
}

func TestSettingsFromEnvErrors(t *testing.T) {
	r := readerFor(map[string]string{"EXECUTOR": "docker"})
	SettingsFromEnv(r, Defaults{MaxConcurrent: 1})
	if r.Err() == nil || !strings.Contains(r.Err().Error(), "EXECUTOR") {
		t.Fatalf("err = %v", r.Err())
	}
	r = readerFor(nil)
	SettingsFromEnv(r, Defaults{MaxConcurrent: 1})
	if r.Err() == nil || !strings.Contains(r.Err().Error(), "JOB_IMAGE is required") {
		t.Fatalf("err = %v", r.Err())
	}
}
