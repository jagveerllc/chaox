package executor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func testKube(t *testing.T, cfg KubernetesConfig) (*Kubernetes, *fake.Clientset) {
	t.Helper()
	client := fake.NewSimpleClientset()
	if cfg.Image == "" {
		cfg.Image = "ghcr.io/example/chaox-runtime:1.0.0"
	}
	if cfg.Namespace == "" {
		cfg.Namespace = "chaox"
	}
	k, err := NewKubernetesWithClient(client, cfg)
	if err != nil {
		t.Fatal(err)
	}
	return k, client
}

func sampleTask() Task {
	return Task{
		Name:        "run-1234",
		Labels:      map[string]string{"run-id": "1234"},
		Annotations: map[string]string{"chaox/artifact-uri": "s3://chaox/runs/1234/run.json"},
		Env: []EnvVar{
			{Name: "KIND", Value: "quick"},
			{Name: "HOME", Value: "/should/be/overridden"},
		},
		Command:      []string{"/opt/chaox/bin/python", "-I", "-m", "chaox_worker"},
		Timeout:      90 * time.Second,
		QueueTimeout: 10 * time.Minute,
		Resources: Resources{
			CPURequest: "500m", CPULimit: "2", MemoryRequest: "1Gi", MemoryLimit: "4Gi",
		},
	}
}

func envMap(c corev1.Container) map[string]string {
	m := map[string]string{}
	for _, e := range c.Env {
		m[e.Name] = e.Value
	}
	return m
}

func TestJobSpec(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{
		Namespace:               "chaox-runs",
		ServiceAccount:          "chaox-run-job-prod",
		ImagePullSecrets:        []string{"ghcr", " "},
		TTLSecondsAfterFinished: 600,
		ManagedBy:               "chaox-cloudrunner",
	})
	job, err := k.JobSpec(sampleTask())
	if err != nil {
		t.Fatal(err)
	}
	if job.Namespace != "chaox-runs" || job.Name != "run-1234" {
		t.Fatalf("meta = %s/%s", job.Namespace, job.Name)
	}
	if job.Labels[TaskLabel] != "run-1234" || job.Labels["run-id"] != "1234" ||
		job.Labels["app.kubernetes.io/managed-by"] != "chaox-cloudrunner" {
		t.Fatalf("labels = %v", job.Labels)
	}
	if job.Annotations["chaox/artifact-uri"] == "" {
		t.Fatal("annotations missing")
	}
	spec := job.Spec
	if *spec.BackoffLimit != 0 || *spec.TTLSecondsAfterFinished != 600 || *spec.ActiveDeadlineSeconds != 690 {
		t.Fatalf("job spec = backoff %d ttl %d deadline %d", *spec.BackoffLimit, *spec.TTLSecondsAfterFinished, *spec.ActiveDeadlineSeconds)
	}
	pod := spec.Template.Spec
	if *pod.ActiveDeadlineSeconds != 90 {
		t.Fatalf("pod deadline = %d; waiting for a node must not count", *pod.ActiveDeadlineSeconds)
	}
	if pod.ServiceAccountName != "chaox-run-job-prod" {
		t.Fatalf("service account = %q", pod.ServiceAccountName)
	}
	if pod.AutomountServiceAccountToken == nil || *pod.AutomountServiceAccountToken {
		t.Fatal("service account token must not be mounted")
	}
	if len(pod.ImagePullSecrets) != 1 || pod.ImagePullSecrets[0].Name != "ghcr" {
		t.Fatalf("pull secrets = %v", pod.ImagePullSecrets)
	}
	if spec.Template.Labels[TaskLabel] != "run-1234" {
		t.Fatal("pod template must carry the task label")
	}
	sc := pod.SecurityContext
	if sc == nil || !*sc.RunAsNonRoot || *sc.RunAsUser != 65532 || sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("pod security context = %+v", sc)
	}
	c := pod.Containers[0]
	if c.Image != "ghcr.io/example/chaox-runtime:1.0.0" || c.ImagePullPolicy != corev1.PullIfNotPresent {
		t.Fatalf("image = %s %s", c.Image, c.ImagePullPolicy)
	}
	if len(c.Command) != 4 || c.Command[0] != "/opt/chaox/bin/python" || c.Args != nil {
		t.Fatalf("command = %v, args = %v (no shell expected)", c.Command, c.Args)
	}
	if *c.SecurityContext.AllowPrivilegeEscalation || c.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Fatal("container must drop privileges")
	}
	if c.TerminationMessagePolicy != corev1.TerminationMessageFallbackToLogsOnError {
		t.Fatal("termination message policy should fall back to logs")
	}
	env := envMap(c)
	if env["KIND"] != "quick" || env["HOME"] != "/workspace" || env["WORKSPACE"] != "/workspace" ||
		env["RESULT_FILE"] != "/dev/termination-log" {
		t.Fatalf("env = %v", env)
	}
	if len(c.EnvFrom) != 0 {
		t.Fatalf("envFrom = %+v, want no credentials", c.EnvFrom)
	}
	if c.Resources.Limits.Memory().String() != "4Gi" || c.Resources.Requests.Cpu().String() != "500m" {
		t.Fatalf("resources = %+v", c.Resources)
	}
}

func TestJobSpecDefaults(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{})
	task := sampleTask()
	task.Timeout = 0
	task.Resources = Resources{}
	job, err := k.JobSpec(task)
	if err != nil {
		t.Fatal(err)
	}
	pod := job.Spec.Template.Spec
	if r := pod.Containers[0].Resources; len(r.Limits) != 0 || len(r.Requests) != 0 {
		t.Fatalf("resources = %+v", r)
	}
	if len(pod.NodeSelector) != 0 || len(pod.Tolerations) != 0 {
		t.Fatal("run pods carry no node selector or tolerations")
	}
	if job.Spec.ActiveDeadlineSeconds != nil || job.Spec.Template.Spec.ActiveDeadlineSeconds != nil {
		t.Fatal("zero timeout means no deadline")
	}
	if pod.ServiceAccountName != "" || *job.Spec.TTLSecondsAfterFinished != 3600 {
		t.Fatal("defaults not applied")
	}
}

func TestJobSpecRejectsBadQuantities(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{})
	task := sampleTask()
	task.Resources.MemoryLimit = "lots"
	if _, err := k.JobSpec(task); err == nil {
		t.Fatal("invalid quantity must be an error, not a panic")
	}
}

func TestNewKubernetesValidation(t *testing.T) {
	if _, err := NewKubernetesWithClient(fake.NewSimpleClientset(), KubernetesConfig{Namespace: "x"}); err == nil {
		t.Fatal("image is required")
	}
	if _, err := NewKubernetesWithClient(fake.NewSimpleClientset(), KubernetesConfig{Namespace: "x", Image: "i", ImagePullPolicy: "Sometimes"}); err == nil {
		t.Fatal("bad pull policy must be rejected")
	}
}

func TestDetectNamespace(t *testing.T) {
	env := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
	}
	file := func(content string) func(string) ([]byte, error) {
		return func(p string) ([]byte, error) {
			if p != ServiceAccountNamespaceFile || content == "" {
				return nil, os.ErrNotExist
			}
			return []byte(content + "\n"), nil
		}
	}
	if got := DetectNamespace(env(map[string]string{"POD_NAMESPACE": "from-downward-api"}), file("from-file"), "kube"); got != "from-downward-api" {
		t.Fatalf("got %s", got)
	}
	if got := DetectNamespace(env(nil), file("from-file"), "kube"); got != "from-file" {
		t.Fatalf("got %s", got)
	}
	if got := DetectNamespace(env(nil), file(""), "kube"); got != "kube" {
		t.Fatalf("got %s", got)
	}
	if got := DetectNamespace(env(nil), file(""), ""); got != "default" {
		t.Fatalf("got %s", got)
	}
}

func TestKubernetesLifecycle(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{Namespace: "chaox"})
	ctx := context.Background()
	task := sampleTask()
	if err := k.Submit(ctx, task); err != nil {
		t.Fatal(err)
	}
	if err := k.Submit(ctx, task); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("duplicate submit: %v", err)
	}
	s, err := k.Status(ctx, task.Name)
	if err != nil || s.State != StatePending {
		t.Fatalf("new job = %+v, %v", s, err)
	}
	if s.Annotations["chaox/artifact-uri"] == "" {
		t.Fatal("annotations must be readable from the job")
	}

	// An active Job whose pod isn't there yet, or waits for a node or its
	// image, has not started.
	setJobStatus(t, client, task.Name, batchv1.JobStatus{Active: 1, StartTime: &metav1.Time{Time: time.Now()}})
	if s, _ = k.Status(ctx, task.Name); s.State != StatePending || s.StartedAt != nil {
		t.Fatalf("job without a pod = %+v", s)
	}
	waiting := addPodWithState(t, client, task.Name, corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}})
	if s, _ = k.Status(ctx, task.Name); s.State != StatePending || s.StartedAt != nil {
		t.Fatalf("job with a pending pod = %+v", s)
	}
	started := time.Date(2026, 12, 22, 10, 4, 0, 0, time.UTC)
	waiting.Status.ContainerStatuses[0].State = corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.NewTime(started)}}
	if _, err := client.CoreV1().Pods("chaox").UpdateStatus(ctx, waiting, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if s, _ = k.Status(ctx, task.Name); s.State != StateRunning || s.StartedAt == nil || !s.StartedAt.Equal(started) {
		t.Fatalf("running job = %+v", s)
	}
	if err := client.CoreV1().Pods("chaox").Delete(ctx, waiting.Name, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}

	// A failed pod with a termination message.
	addPod(t, client, task.Name, corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error", Message: "upload failed\n"})
	setJobStatus(t, client, task.Name, batchv1.JobStatus{
		Failed:     1,
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", LastTransitionTime: metav1.Now()}},
	})
	s, err = k.Status(ctx, task.Name)
	if err != nil {
		t.Fatal(err)
	}
	if s.State != StateFailed || s.Reason != ReasonError || s.Message != "upload failed" || *s.ExitCode != 1 || s.CompletedAt == nil {
		t.Fatalf("failed job = %+v", s)
	}

	if err := k.Cancel(ctx, task.Name); err != nil {
		t.Fatal(err)
	}
	if _, err := k.Status(ctx, task.Name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted job: %v", err)
	}
	if err := k.Cancel(ctx, task.Name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second cancel: %v", err)
	}
}

func TestKubernetesStatusDeadlineAndSuccess(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	slow := sampleTask()
	slow.Name = "run-slow"
	_ = k.Submit(ctx, slow)
	setJobStatus(t, client, "run-slow", batchv1.JobStatus{
		Failed:     1,
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "DeadlineExceeded"}},
	})
	s, _ := k.Status(ctx, "run-slow")
	if s.Reason != ReasonDeadlineExceeded || s.Message != "exceeded the time limit of 90s" {
		t.Fatalf("deadline = %+v", s)
	}

	// The kubelet ends a pod past its own deadline, and the Job only says that it failed.
	late := sampleTask()
	late.Name = "run-late"
	_ = k.Submit(ctx, late)
	pod := addPodWithState(t, client, late.Name, corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 137}})
	pod.Status.Phase, pod.Status.Reason = corev1.PodFailed, "DeadlineExceeded"
	if _, err := client.CoreV1().Pods("chaox").UpdateStatus(ctx, pod, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	setJobStatus(t, client, late.Name, batchv1.JobStatus{
		Failed:     1,
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded"}},
	})
	if s, _ = k.Status(ctx, late.Name); s.Reason != ReasonDeadlineExceeded || s.Message != "exceeded the time limit of 90s" {
		t.Fatalf("pod deadline = %+v", s)
	}

	ok := sampleTask()
	ok.Name = "run-ok"
	_ = k.Submit(ctx, ok)
	done := metav1.Now()
	setJobStatus(t, client, "run-ok", batchv1.JobStatus{
		Succeeded: 1, CompletionTime: &done,
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}},
	})
	if s, _ = k.Status(ctx, "run-ok"); s.State != StateSucceeded || s.CompletedAt == nil {
		t.Fatalf("success = %+v", s)
	}
}

// Billing counts the task container's run, not the Job's: a Job that waited
// two minutes for a GPU node and an image pull, then ran 75 seconds, reports
// 75 seconds.
func TestKubernetesStatusTimesComeFromTheTaskContainer(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	task := sampleTask()
	_ = k.Submit(ctx, task)
	jobStart := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	containerStart := jobStart.Add(2 * time.Minute)
	containerEnd := containerStart.Add(75 * time.Second)
	jobEnd := containerEnd.Add(4 * time.Second)

	// Running: the pod's container has started.
	setJobStatus(t, client, task.Name, batchv1.JobStatus{Active: 1, StartTime: &metav1.Time{Time: jobStart}})
	pod := addPodWithState(t, client, task.Name, corev1.ContainerState{
		Running: &corev1.ContainerStateRunning{StartedAt: metav1.Time{Time: containerStart}},
	})
	s, _ := k.Status(ctx, task.Name)
	if s.State != StateRunning || !s.StartedAt.Equal(containerStart) || s.CompletedAt != nil {
		t.Fatalf("running = %+v", s)
	}

	// Done: the container's start and finish, not the Job's.
	pod.Status.ContainerStatuses[0].State = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
		ExitCode: 0, StartedAt: metav1.Time{Time: containerStart}, FinishedAt: metav1.Time{Time: containerEnd},
	}}
	if _, err := client.CoreV1().Pods("chaox").UpdateStatus(ctx, pod, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	setJobStatus(t, client, task.Name, batchv1.JobStatus{
		Succeeded: 1, StartTime: &metav1.Time{Time: jobStart}, CompletionTime: &metav1.Time{Time: jobEnd},
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}},
	})
	s, _ = k.Status(ctx, task.Name)
	if s.State != StateSucceeded || !s.StartedAt.Equal(containerStart) || !s.CompletedAt.Equal(containerEnd) {
		t.Fatalf("done = %+v", s)
	}

	// The pod is gone (TTL, eviction): the Job's own times are all that is left.
	if err := client.CoreV1().Pods("chaox").Delete(ctx, pod.Name, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	s, _ = k.Status(ctx, task.Name)
	if !s.StartedAt.Equal(jobStart) || !s.CompletedAt.Equal(jobEnd) {
		t.Fatalf("without the pod = %+v", s)
	}
}

func TestKubernetesStatusIgnoresOtherContainers(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	task := sampleTask()
	_ = k.Submit(ctx, task)
	jobStart := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	setJobStatus(t, client, task.Name, batchv1.JobStatus{Active: 1, StartTime: &metav1.Time{Time: jobStart}})
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: task.Name + "-xyz", Namespace: "chaox", Labels: map[string]string{TaskLabel: task.Name}},
		Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{
			Name:  "sidecar",
			State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.Time{Time: jobStart.Add(time.Hour)}}},
		}}},
	}
	if _, err := client.CoreV1().Pods("chaox").Create(ctx, pod, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if s, _ := k.Status(ctx, task.Name); s.State != StatePending || s.StartedAt != nil {
		t.Fatalf("another container's start was used: %+v", s)
	}
}

func setJobStatus(t *testing.T, client *fake.Clientset, name string, st batchv1.JobStatus) {
	t.Helper()
	jobs := client.BatchV1().Jobs("chaox")
	job, err := jobs.Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	job.Status = st
	if _, err := jobs.UpdateStatus(context.Background(), job, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
}

func addPodWithState(t *testing.T, client *fake.Clientset, task string, state corev1.ContainerState) *corev1.Pod {
	t.Helper()
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: task + "-abcde", Namespace: "chaox", Labels: map[string]string{TaskLabel: task}},
		Status:     corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "task", State: state}}},
	}
	created, err := client.CoreV1().Pods("chaox").Create(context.Background(), pod, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return created
}

func addPod(t *testing.T, client *fake.Clientset, task string, term corev1.ContainerStateTerminated) {
	t.Helper()
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: task + "-abcde", Namespace: "chaox", Labels: map[string]string{TaskLabel: task}},
		Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{
			Name:  "task",
			State: corev1.ContainerState{Terminated: &term},
		}}},
	}
	if _, err := client.CoreV1().Pods("chaox").Create(context.Background(), pod, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
}

// Run pods for untrusted code: a sandboxed runtime class, a read-only image
// with a tmpfs /tmp and no service links.
func TestJobSpecSandbox(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{
		RuntimeClassName:       "gvisor",
		ReadOnlyRootFilesystem: true,
		TmpSizeLimit:           "64Mi",
		WorkspaceSizeLimit:     "1Gi",
	})
	job, err := k.JobSpec(sampleTask())
	if err != nil {
		t.Fatal(err)
	}
	pod := job.Spec.Template.Spec
	if pod.RuntimeClassName == nil || *pod.RuntimeClassName != "gvisor" {
		t.Fatalf("runtime class = %v", pod.RuntimeClassName)
	}
	if pod.EnableServiceLinks == nil || *pod.EnableServiceLinks {
		t.Fatal("service links must be off")
	}
	c := pod.Containers[0]
	if !*c.SecurityContext.ReadOnlyRootFilesystem || !*c.SecurityContext.RunAsNonRoot {
		t.Fatalf("container security context = %+v", c.SecurityContext)
	}
	mounts := map[string]string{}
	for _, m := range c.VolumeMounts {
		mounts[m.Name] = m.MountPath
	}
	if mounts["workspace"] != "/workspace" || mounts["tmp"] != "/tmp" {
		t.Fatalf("mounts = %v", mounts)
	}
	for _, v := range pod.Volumes {
		switch v.Name {
		case "tmp":
			if v.EmptyDir.Medium != corev1.StorageMediumMemory || v.EmptyDir.SizeLimit.String() != "64Mi" {
				t.Fatalf("tmp = %+v", v.EmptyDir)
			}
		case "workspace":
			if v.EmptyDir.Medium != "" || v.EmptyDir.SizeLimit.String() != "1Gi" {
				t.Fatalf("workspace = %+v", v.EmptyDir)
			}
		default:
			t.Fatalf("unexpected volume %s", v.Name)
		}
	}
}

func TestJobSpecDefaultsAddNoSandboxSettings(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{})
	job, err := k.JobSpec(sampleTask())
	if err != nil {
		t.Fatal(err)
	}
	pod := job.Spec.Template.Spec
	if pod.RuntimeClassName != nil || len(pod.Volumes) != 1 || *pod.Containers[0].SecurityContext.ReadOnlyRootFilesystem {
		t.Fatalf("defaults changed: runtime class %v, volumes %v", pod.RuntimeClassName, pod.Volumes)
	}
	if pod.Volumes[0].EmptyDir.SizeLimit != nil {
		t.Fatal("workspace has no size limit by default")
	}
}

func TestNewKubernetesRejectsBadSandboxSettings(t *testing.T) {
	for _, cfg := range []KubernetesConfig{
		{Image: "x", TmpSizeLimit: "lots"},
		{Image: "x", WorkspaceSizeLimit: "1 GB"},
		{Image: "x", RuntimeClassName: "gVisor!"},
	} {
		if _, err := NewKubernetesWithClient(fake.NewSimpleClientset(), cfg); err == nil {
			t.Errorf("%+v was accepted", cfg)
		}
	}
}

func TestJobSpecNeedsACommand(t *testing.T) {
	k, _ := testKube(t, KubernetesConfig{})
	for _, command := range [][]string{nil, {""}} {
		task := sampleTask()
		task.Command = command
		if _, err := k.JobSpec(task); err == nil {
			t.Fatalf("command %q was accepted", command)
		}
	}
}

func TestKubernetesStatusReportsEviction(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	task := sampleTask()
	_ = k.Submit(ctx, task)
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: task.Name + "-abcde", Namespace: "chaox", Labels: map[string]string{TaskLabel: task.Name}},
		Status: corev1.PodStatus{
			Phase: corev1.PodFailed, Reason: "Evicted",
			Message: "Usage of EmptyDir volume \"workspace\" exceeds the limit \"1Gi\".",
			// The task wrote its own termination message, posing as node
			// pressure: the kubelet's message wins.
			ContainerStatuses: []corev1.ContainerStatus{{Name: k.cfg.ContainerName, State: corev1.ContainerState{
				Terminated: &corev1.ContainerStateTerminated{ExitCode: 137, Message: "The node was low on resource: memory."},
			}}},
		},
	}
	if _, err := client.CoreV1().Pods("chaox").Create(ctx, pod, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	setJobStatus(t, client, task.Name, batchv1.JobStatus{
		Failed:     1,
		Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded"}},
	})
	s, err := k.Status(ctx, task.Name)
	if err != nil {
		t.Fatal(err)
	}
	if s.State != StateFailed || s.Reason != ReasonEvicted || !strings.Contains(s.Message, "exceeds the limit") ||
		strings.Contains(s.Message, "node was low") {
		t.Fatalf("evicted = %+v", s)
	}
}

// Without a kubelet message, an eviction reports no message at all: the
// task's own termination message must not stand in for the kubelet's.
func TestKubernetesEvictionIgnoresTheTasksMessage(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	for i, forged := range []string{
		"Usage of EmptyDir volume \"workspace\" exceeds the limit \"1Gi\".",
		"The node was low on resource: memory.",
	} {
		task := sampleTask()
		task.Name = fmt.Sprintf("run-evicted-%d", i)
		_ = k.Submit(ctx, task)
		pod := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: task.Name + "-abcde", Namespace: "chaox", Labels: map[string]string{TaskLabel: task.Name}},
			Status: corev1.PodStatus{
				Phase: corev1.PodFailed, Reason: "Evicted",
				ContainerStatuses: []corev1.ContainerStatus{{Name: k.cfg.ContainerName, State: corev1.ContainerState{
					Terminated: &corev1.ContainerStateTerminated{ExitCode: 137, Message: forged},
				}}},
			},
		}
		if _, err := client.CoreV1().Pods("chaox").Create(ctx, pod, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		setJobStatus(t, client, task.Name, batchv1.JobStatus{
			Failed:     1,
			Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded"}},
		})
		s, err := k.Status(ctx, task.Name)
		if err != nil {
			t.Fatal(err)
		}
		if s.State != StateFailed || s.Reason != ReasonEvicted || s.Message != "" {
			t.Fatalf("evicted with the task's message %q: %+v", forged, s)
		}
	}
}

// A Job whose task container has terminated is done, before the Job
// controller marks it: Jobs never retry, so the container's end is final.
func TestKubernetesStatusTrustsATerminatedContainer(t *testing.T) {
	k, client := testKube(t, KubernetesConfig{})
	ctx := context.Background()
	start := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	end := start.Add(3 * time.Second)

	ok := sampleTask()
	ok.Name = "run-ok"
	_ = k.Submit(ctx, ok)
	setJobStatus(t, client, "run-ok", batchv1.JobStatus{Active: 1, StartTime: &metav1.Time{Time: start}})
	addPod(t, client, "run-ok", corev1.ContainerStateTerminated{ExitCode: 0, StartedAt: metav1.Time{Time: start}, FinishedAt: metav1.Time{Time: end}})
	s, _ := k.Status(ctx, "run-ok")
	if s.State != StateSucceeded || !s.CompletedAt.Equal(end) || *s.ExitCode != 0 {
		t.Fatalf("succeeded container = %+v", s)
	}

	oom := sampleTask()
	oom.Name = "run-oom"
	_ = k.Submit(ctx, oom)
	setJobStatus(t, client, "run-oom", batchv1.JobStatus{Active: 1})
	addPod(t, client, "run-oom", corev1.ContainerStateTerminated{ExitCode: 137, Reason: "OOMKilled", StartedAt: metav1.Time{Time: start}, FinishedAt: metav1.Time{Time: end}})
	s, _ = k.Status(ctx, "run-oom")
	if s.State != StateFailed || s.Reason != ReasonOOMKilled || *s.ExitCode != 137 || !s.CompletedAt.Equal(end) {
		t.Fatalf("OOM-killed container = %+v", s)
	}
}
