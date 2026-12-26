package executor

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// TaskLabel is set on every Job and pod; its value is the task name.
const TaskLabel = "chaox/task"

// ServiceAccountNamespaceFile is where Kubernetes mounts the pod's namespace.
const ServiceAccountNamespaceFile = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"

// KubernetesConfig configures the Job executor.
type KubernetesConfig struct {
	// Namespace for Jobs. Empty means DetectNamespace.
	Namespace string
	// Image runs the task: it must provide the command's program.
	Image string
	// ImagePullPolicy defaults to IfNotPresent.
	ImagePullPolicy string
	// ImagePullSecrets are Secret names in Namespace.
	ImagePullSecrets []string
	// ServiceAccount for Job pods. Empty uses the namespace default. Its
	// token is never mounted; it exists for cloud identity (Workload Identity,
	// IRSA).
	ServiceAccount string
	// TTLSecondsAfterFinished for finished Jobs. Default 3600.
	TTLSecondsAfterFinished int32
	// ManagedBy is written to app.kubernetes.io/managed-by.
	ManagedBy string
	// ContainerName defaults to "task".
	ContainerName string
	// RunAsUser/RunAsGroup for the pod. Default 65532 (the job images' user).
	RunAsUser int64
	// RuntimeClassName, if set, runs Job pods under that RuntimeClass, for
	// example a gVisor sandbox ("gvisor").
	RuntimeClassName string
	// ReadOnlyRootFilesystem mounts the image read-only. The task can then
	// only write to /workspace and, with TmpSizeLimit, /tmp.
	ReadOnlyRootFilesystem bool
	// TmpSizeLimit, if set (a quantity such as 64Mi), mounts a memory-backed
	// emptyDir (tmpfs) of that size at /tmp. It counts toward the memory limit.
	TmpSizeLimit string
	// WorkspaceSizeLimit, if set, caps the /workspace emptyDir; a pod that
	// writes more is evicted.
	WorkspaceSizeLimit string
}

// Kubernetes runs tasks as batch/v1 Jobs.
type Kubernetes struct {
	client kubernetes.Interface
	cfg    KubernetesConfig
}

// NewKubernetes connects with in-cluster credentials, falling back to the
// default kubeconfig (KUBECONFIG or ~/.kube/config) for local development.
func NewKubernetes(cfg KubernetesConfig) (*Kubernetes, error) {
	kubeconfig := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		clientcmd.NewDefaultClientConfigLoadingRules(), &clientcmd.ConfigOverrides{})
	restCfg, err := rest.InClusterConfig()
	kubeconfigNS := ""
	if err != nil {
		restCfg, err = kubeconfig.ClientConfig()
		if err != nil {
			return nil, fmt.Errorf("kubernetes executor: no in-cluster config and no usable kubeconfig: %w", err)
		}
		if ns, _, nsErr := kubeconfig.Namespace(); nsErr == nil {
			kubeconfigNS = ns
		}
	}
	client, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes executor: %w", err)
	}
	if cfg.Namespace == "" {
		cfg.Namespace = DetectNamespace(os.LookupEnv, os.ReadFile, kubeconfigNS)
	}
	return NewKubernetesWithClient(client, cfg)
}

// NewKubernetesWithClient is NewKubernetes with an existing client (tests use
// the fake clientset).
func NewKubernetesWithClient(client kubernetes.Interface, cfg KubernetesConfig) (*Kubernetes, error) {
	if cfg.Image == "" {
		return nil, errors.New("kubernetes executor: JOB_IMAGE is required")
	}
	if cfg.Namespace == "" {
		cfg.Namespace = DetectNamespace(os.LookupEnv, os.ReadFile, "")
	}
	if cfg.ImagePullPolicy == "" {
		cfg.ImagePullPolicy = string(corev1.PullIfNotPresent)
	}
	switch corev1.PullPolicy(cfg.ImagePullPolicy) {
	case corev1.PullAlways, corev1.PullIfNotPresent, corev1.PullNever:
	default:
		return nil, fmt.Errorf("kubernetes executor: invalid image pull policy %q", cfg.ImagePullPolicy)
	}
	if cfg.TTLSecondsAfterFinished <= 0 {
		cfg.TTLSecondsAfterFinished = 3600
	}
	if cfg.ContainerName == "" {
		cfg.ContainerName = "task"
	}
	if cfg.RunAsUser <= 0 {
		cfg.RunAsUser = 65532
	}
	for name, q := range map[string]string{"tmp size limit": cfg.TmpSizeLimit, "workspace size limit": cfg.WorkspaceSizeLimit} {
		if q == "" {
			continue
		}
		if _, err := resource.ParseQuantity(q); err != nil {
			return nil, fmt.Errorf("kubernetes executor: invalid %s %q: %w", name, q, err)
		}
	}
	if cfg.RuntimeClassName != "" && !dns1123Subdomain.MatchString(cfg.RuntimeClassName) {
		return nil, fmt.Errorf("kubernetes executor: invalid runtime class name %q", cfg.RuntimeClassName)
	}
	return &Kubernetes{client: client, cfg: cfg}, nil
}

// DetectNamespace picks the Job namespace when JOB_NAMESPACE is unset: the
// downward-API POD_NAMESPACE variable, then the service account namespace
// file, then the kubeconfig context namespace, then "default".
func DetectNamespace(lookupEnv func(string) (string, bool), readFile func(string) ([]byte, error), kubeconfigNS string) string {
	if v, ok := lookupEnv("POD_NAMESPACE"); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	if b, err := readFile(ServiceAccountNamespaceFile); err == nil && strings.TrimSpace(string(b)) != "" {
		return strings.TrimSpace(string(b))
	}
	if kubeconfigNS != "" {
		return kubeconfigNS
	}
	return "default"
}

// Namespace is where Jobs are created.
func (k *Kubernetes) Namespace() string { return k.cfg.Namespace }

// Kind implements Executor.
func (k *Kubernetes) Kind() string { return KindKubernetes }

// JobSpec renders the Job for a task. Exported for tests and debugging.
func (k *Kubernetes) JobSpec(t Task) (*batchv1.Job, error) {
	if err := validateTask(&t); err != nil {
		return nil, err
	}
	if len(t.Secret) > 0 {
		return nil, fmt.Errorf("task %s: the kubernetes executor has no stdin for a secret; pass it in Env", t.Name)
	}
	res, err := resourceRequirements(t.Resources)
	if err != nil {
		return nil, fmt.Errorf("task %s: %w", t.Name, err)
	}

	labels := copyMap(t.Labels)
	if labels == nil {
		labels = map[string]string{}
	}
	labels[TaskLabel] = t.Name
	if k.cfg.ManagedBy != "" {
		labels["app.kubernetes.io/managed-by"] = k.cfg.ManagedBy
	}

	env := make([]corev1.EnvVar, 0, len(t.Env)+4)
	reserved := map[string]bool{"WORKSPACE": true, "HOME": true, "RESULT_FILE": true}
	for _, e := range t.Env {
		if !reserved[e.Name] {
			env = append(env, corev1.EnvVar{Name: e.Name, Value: e.Value})
		}
	}
	env = append(env,
		corev1.EnvVar{Name: "WORKSPACE", Value: "/workspace"},
		corev1.EnvVar{Name: "HOME", Value: "/workspace"},
		corev1.EnvVar{Name: "RESULT_FILE", Value: corev1.TerminationMessagePathDefault},
	)

	var pullSecrets []corev1.LocalObjectReference
	for _, s := range k.cfg.ImagePullSecrets {
		if s = strings.TrimSpace(s); s != "" {
			pullSecrets = append(pullSecrets, corev1.LocalObjectReference{Name: s})
		}
	}
	// The pod's deadline counts from when a node takes it, the Job's from when
	// the Job is created.
	var podDeadline, jobDeadline *int64
	if t.Timeout > 0 {
		podDeadline = ptr(int64(math.Ceil(t.Timeout.Seconds())))
		jobDeadline = ptr(int64(math.Ceil((t.QueueTimeout + t.Timeout).Seconds())))
	}
	workspace := &corev1.EmptyDirVolumeSource{}
	if k.cfg.WorkspaceSizeLimit != "" {
		q := resource.MustParse(k.cfg.WorkspaceSizeLimit)
		workspace.SizeLimit = &q
	}
	volumes := []corev1.Volume{{Name: "workspace", VolumeSource: corev1.VolumeSource{EmptyDir: workspace}}}
	mounts := []corev1.VolumeMount{{Name: "workspace", MountPath: "/workspace"}}
	if k.cfg.TmpSizeLimit != "" {
		q := resource.MustParse(k.cfg.TmpSizeLimit)
		volumes = append(volumes, corev1.Volume{Name: "tmp", VolumeSource: corev1.VolumeSource{
			EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: &q},
		}})
		mounts = append(mounts, corev1.VolumeMount{Name: "tmp", MountPath: "/tmp"})
	}
	var runtimeClass *string
	if k.cfg.RuntimeClassName != "" {
		runtimeClass = ptr(k.cfg.RuntimeClassName)
	}
	uid := k.cfg.RunAsUser
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:        t.Name,
			Namespace:   k.cfg.Namespace,
			Labels:      labels,
			Annotations: copyMap(t.Annotations),
		},
		Spec: batchv1.JobSpec{
			BackoffLimit:            ptr(int32(0)),
			TTLSecondsAfterFinished: ptr(k.cfg.TTLSecondsAfterFinished),
			ActiveDeadlineSeconds:   jobDeadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: copyMap(labels)},
				Spec: corev1.PodSpec{
					ActiveDeadlineSeconds:        podDeadline,
					ServiceAccountName:           k.cfg.ServiceAccount,
					AutomountServiceAccountToken: ptr(false),
					// No *_SERVICE_HOST variables: tasks learn nothing about the
					// cluster's services from their environment.
					EnableServiceLinks: ptr(false),
					RuntimeClassName:   runtimeClass,
					RestartPolicy:      corev1.RestartPolicyNever,
					ImagePullSecrets:   pullSecrets,
					SecurityContext: &corev1.PodSecurityContext{
						RunAsNonRoot:   ptr(true),
						RunAsUser:      ptr(uid),
						RunAsGroup:     ptr(uid),
						FSGroup:        ptr(uid),
						SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
					},
					Containers: []corev1.Container{{
						Name:                     k.cfg.ContainerName,
						Image:                    k.cfg.Image,
						ImagePullPolicy:          corev1.PullPolicy(k.cfg.ImagePullPolicy),
						Command:                  append([]string(nil), t.Command...),
						Env:                      env,
						Resources:                res,
						TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
						SecurityContext: &corev1.SecurityContext{
							AllowPrivilegeEscalation: ptr(false),
							ReadOnlyRootFilesystem:   ptr(k.cfg.ReadOnlyRootFilesystem),
							RunAsNonRoot:             ptr(true),
							Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
						},
						VolumeMounts: mounts,
					}},
					Volumes: volumes,
				},
			},
		},
	}, nil
}

func resourceRequirements(r Resources) (corev1.ResourceRequirements, error) {
	req, lim := corev1.ResourceList{}, corev1.ResourceList{}
	set := func(list corev1.ResourceList, name corev1.ResourceName, v string) error {
		if v == "" {
			return nil
		}
		q, err := resource.ParseQuantity(v)
		if err != nil {
			return fmt.Errorf("invalid %s quantity %q: %w", name, v, err)
		}
		list[name] = q
		return nil
	}
	for _, s := range []struct {
		list corev1.ResourceList
		name corev1.ResourceName
		v    string
	}{
		{req, corev1.ResourceCPU, r.CPURequest},
		{lim, corev1.ResourceCPU, r.CPULimit},
		{req, corev1.ResourceMemory, r.MemoryRequest},
		{lim, corev1.ResourceMemory, r.MemoryLimit},
	} {
		if err := set(s.list, s.name, s.v); err != nil {
			return corev1.ResourceRequirements{}, err
		}
	}
	out := corev1.ResourceRequirements{}
	if len(req) > 0 {
		out.Requests = req
	}
	if len(lim) > 0 {
		out.Limits = lim
	}
	return out, nil
}

// Submit implements Executor.
func (k *Kubernetes) Submit(ctx context.Context, t Task) error {
	job, err := k.JobSpec(t)
	if err != nil {
		return err
	}
	_, err = k.client.BatchV1().Jobs(k.cfg.Namespace).Create(ctx, job, metav1.CreateOptions{})
	if apierrors.IsAlreadyExists(err) {
		return fmt.Errorf("%s: %w", t.Name, ErrAlreadyExists)
	}
	if err != nil {
		return fmt.Errorf("create job %s/%s: %w", k.cfg.Namespace, t.Name, err)
	}
	return nil
}

// Status implements Executor.
func (k *Kubernetes) Status(ctx context.Context, name string) (*Status, error) {
	job, err := k.client.BatchV1().Jobs(k.cfg.Namespace).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("get job %s/%s: %w", k.cfg.Namespace, name, err)
	}
	s := &Status{
		Name:        name,
		State:       StatePending,
		Labels:      copyMap(job.Labels),
		Annotations: copyMap(job.Annotations),
		CreatedAt:   timePtr(job.CreationTimestamp.Time),
	}
	var failedCond *batchv1.JobCondition
	complete := false
	for i := range job.Status.Conditions {
		c := &job.Status.Conditions[i]
		if c.Status != corev1.ConditionTrue {
			continue
		}
		switch c.Type {
		case batchv1.JobComplete:
			complete = true
		case batchv1.JobFailed:
			failedCond = c
		}
	}
	switch {
	case complete || (failedCond == nil && job.Status.Succeeded > 0):
		s.State = StateSucceeded
		if job.Status.CompletionTime != nil {
			s.CompletedAt = timePtr(job.Status.CompletionTime.Time)
		}
	case failedCond != nil || job.Status.Failed > 0:
		s.State = StateFailed
		s.Reason = ReasonError
		if failedCond != nil {
			if failedCond.Reason == string(batchv1.JobReasonDeadlineExceeded) {
				s.Reason = ReasonDeadlineExceeded
			}
			s.CompletedAt = timePtr(failedCond.LastTransitionTime.Time)
		}
	}
	// An active Job is not a running task: Kubernetes counts a pod that still
	// waits for a node or its image as active. Only the container tells.

	pod := k.latestPod(ctx, name)
	if pod == nil && s.Done() && job.Status.StartTime != nil {
		// The pod is gone, and its container's own times with it.
		s.StartedAt = timePtr(job.Status.StartTime.Time)
	}
	if pod != nil {
		for _, cs := range pod.Status.ContainerStatuses {
			if cs.Name != k.cfg.ContainerName {
				continue
			}
			// The task runs from its container's start: the Job's StartTime also
			// counts scheduling, node scale-up and the image pull.
			if run := cs.State.Running; run != nil {
				if !s.Done() {
					s.State = StateRunning
				}
				if !run.StartedAt.IsZero() {
					s.StartedAt = timePtr(run.StartedAt.Time)
				}
			}
			term := cs.State.Terminated
			if term == nil {
				continue
			}
			// Jobs never retry (backoffLimit 0, restartPolicy Never), so the
			// task's terminated container is final: report it now rather than
			// when the Job controller marks the Job, seconds later.
			if !s.Done() {
				if term.ExitCode == 0 {
					s.State = StateSucceeded
				} else {
					s.State, s.Reason = StateFailed, ReasonError
				}
			}
			if !term.StartedAt.IsZero() {
				s.StartedAt = timePtr(term.StartedAt.Time)
			}
			if s.Done() && !term.FinishedAt.IsZero() {
				s.CompletedAt = timePtr(term.FinishedAt.Time)
			}
			code := int(term.ExitCode)
			s.ExitCode = &code
			if s.State == StateFailed {
				s.Message = strings.TrimSpace(term.Message)
				if term.Reason == ReasonOOMKilled {
					s.Reason = ReasonOOMKilled
				}
			}
		}
		if s.State == StateFailed && pod.Status.Reason == ReasonEvicted {
			s.Reason = ReasonEvicted
			// Only the kubelet's reason, never the container's termination
			// message: the task can write that one itself, and callers tell a
			// pod over its own storage limits from node pressure by this text.
			// Without a kubelet message the message is empty.
			s.Message = strings.TrimSpace(pod.Status.Message)
		}
		if s.State == StateFailed && pod.Status.Reason == ReasonDeadlineExceeded {
			s.Reason = ReasonDeadlineExceeded
		}
	}
	if limit := job.Spec.Template.Spec.ActiveDeadlineSeconds; s.State == StateFailed && s.Message == "" &&
		s.Reason == ReasonDeadlineExceeded && limit != nil {
		s.Message = fmt.Sprintf("exceeded the time limit of %ds", *limit)
	}
	return s, nil
}

func (k *Kubernetes) latestPod(ctx context.Context, name string) *corev1.Pod {
	pods, err := k.client.CoreV1().Pods(k.cfg.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: TaskLabel + "=" + name,
	})
	if err != nil || len(pods.Items) == 0 {
		return nil
	}
	sort.Slice(pods.Items, func(i, j int) bool {
		return pods.Items[i].CreationTimestamp.After(pods.Items[j].CreationTimestamp.Time)
	})
	return &pods.Items[0]
}

// Cancel implements Executor by deleting the Job and its pods.
func (k *Kubernetes) Cancel(ctx context.Context, name string) error {
	policy := metav1.DeletePropagationBackground
	err := k.client.BatchV1().Jobs(k.cfg.Namespace).Delete(ctx, name, metav1.DeleteOptions{PropagationPolicy: &policy})
	if apierrors.IsNotFound(err) {
		return fmt.Errorf("%s: %w", name, ErrNotFound)
	}
	return err
}

// Healthy implements Executor.
func (k *Kubernetes) Healthy(context.Context) error {
	_, err := k.client.Discovery().ServerVersion()
	return err
}

// Close implements Executor.
func (k *Kubernetes) Close() error { return nil }

func ptr[T any](v T) *T { return &v }
