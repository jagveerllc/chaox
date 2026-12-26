package executor

import (
	"context"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

// TestMain doubles as a task that protects itself like the run worker: it
// becomes non-dumpable, then reads its secret from stdin.
func TestMain(m *testing.M) {
	if os.Getenv("EXECUTOR_TEST_NONDUMPABLE") == "1" {
		_ = makeNonDumpable()
		buf := make([]byte, 256)
		n, _ := os.Stdin.Read(buf)
		os.Stdout.WriteString("secret:" + strings.TrimSpace(string(buf[:n])) + "\n")
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestProcessSecretReachesAProtectedTask(t *testing.T) {
	out := &output{}
	p := newTestProcess(t, ProcessConfig{SecretWait: 5 * time.Second, Output: out})
	err := p.Submit(context.Background(), Task{
		Name:    "run-secret",
		Env:     []EnvVar{{Name: "EXECUTOR_TEST_NONDUMPABLE", Value: "1"}},
		Command: []string{os.Args[0]},
		Secret:  []byte("cxr_token\n"),
	})
	if err != nil {
		t.Fatal(err)
	}
	s := wait(t, p, "run-secret")
	if s.State != StateSucceeded || !strings.Contains(out.String(), "secret:cxr_token") {
		t.Fatalf("status = %+v, output %q", s, out)
	}
	if strings.Contains(strings.Join(p.taskEnv(Task{}, "", "", ""), " "), "cxr_token") {
		t.Fatal("the secret is in the environment")
	}
}

// A process that stays dumpable (anything but the program that protects the
// secret) never gets it on Linux: stdin closes empty.
func TestProcessSecretIsWithheldFromADumpableTask(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("dumpability is a Linux notion; elsewhere the secret is written at once")
	}
	if os.Geteuid() == 0 {
		t.Skip("as root, dumpability can't be observed")
	}
	out := &output{}
	p := newTestProcess(t, ProcessConfig{SecretWait: 200 * time.Millisecond, Output: out})
	_ = p.Submit(context.Background(), Task{Name: "run-dumpable", Command: []string{"cat"}, Secret: []byte("cxr_token\n")})
	if s := wait(t, p, "run-dumpable"); s.State != StateSucceeded || strings.Contains(out.String(), "cxr_token") {
		t.Fatalf("status = %+v, output %q", s, out)
	}
}

func TestJobSpecRefusesSecrets(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{})
	task := sampleTask()
	task.Secret = []byte("x")
	if _, err := k.JobSpec(task); err == nil {
		t.Fatal("a Job can't take a stdin secret")
	}
}
