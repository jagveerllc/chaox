// Package executor runs tasks (checks and runs) either as Kubernetes Jobs or
// as local subprocesses. Both executors start the same command, without a
// shell, with the same environment contract and report the same states, so the
// cloudrunner's HTTP API behaves identically whichever one is configured.
//
// Task contract (both executors set these):
//
//	WORKSPACE    empty scratch directory for the task
//	HOME         same as WORKSPACE
//	RESULT_FILE  file the task may write a one-line failure reason to
//	             (/dev/termination-log in Kubernetes)
package executor

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"time"
)

// Kinds accepted in the EXECUTOR variable.
const (
	KindKubernetes = "kubernetes"
	KindProcess    = "process"
)

// State of a task.
type State string

const (
	StatePending   State = "Pending"
	StateRunning   State = "Running"
	StateSucceeded State = "Succeeded"
	StateFailed    State = "Failed"
)

// Failure reasons reported in Status.Reason.
const (
	ReasonError            = "Error"
	ReasonDeadlineExceeded = "DeadlineExceeded"
	ReasonCancelled        = "Cancelled"
	ReasonOOMKilled        = "OOMKilled"
	ReasonDeleted          = "Deleted"
	// ReasonEvicted: Kubernetes evicted the pod, for example because it
	// wrote more to an emptyDir than its size limit.
	ReasonEvicted = "Evicted"
)

var (
	ErrNotFound      = errors.New("task not found")
	ErrAlreadyExists = errors.New("task already exists")
	ErrQueueFull     = errors.New("task queue is full")
)

// EnvVar is a name/value pair passed to the task.
type EnvVar struct {
	Name  string
	Value string
}

// Resources are Kubernetes quantities. The process executor does not enforce
// them; it relies on the limits of the container it runs in.
type Resources struct {
	CPURequest    string
	CPULimit      string
	MemoryRequest string
	MemoryLimit   string
}

// Task describes one check or run.
type Task struct {
	// Name is unique among live tasks and must be a DNS-1123 label.
	Name string
	// Labels are attached to the Job and its pods (Kubernetes) and kept with
	// the task record (process).
	Labels map[string]string
	// Annotations are metadata a service needs to answer status queries,
	// such as the output URI. They survive a service restart in Kubernetes.
	Annotations map[string]string
	Env         []EnvVar
	// Command is run directly, without a shell: Command[0] is the program
	// (looked up in PATH) and the rest are its arguments.
	Command []string
	// Secret is written to the task's stdin, then stdin is closed (process
	// executor only). It is never put in an environment. On Linux it is
	// written only once the process has made itself non-dumpable (prctl
	// PR_SET_DUMPABLE 0), after which no other process of the same user can
	// open /proc/<pid>/environ or /proc/<pid>/fd/0; a process that doesn't
	// within ProcessConfig.SecretWait gets an empty stdin. It is not private
	// from processes of the same user: one that opened /proc/<pid>/fd/0 before
	// the process turned non-dumpable keeps the pipe and can read the secret
	// from it. Kubernetes tasks run in their own pods: pass secrets in Env
	// there.
	Secret []byte
	// Timeout bounds the task's wall-clock run time. Zero means no limit.
	Timeout time.Duration
	// QueueTimeout is how long a Kubernetes task may wait for a place on a
	// node, or for room in the namespace's quota, before Timeout starts.
	QueueTimeout time.Duration
	Resources    Resources
}

// Status is a point-in-time view of a task.
type Status struct {
	Name        string
	State       State
	Reason      string // set when State is Failed
	Message     string // failure reason written by the task, if any
	ExitCode    *int
	Labels      map[string]string
	Annotations map[string]string
	CreatedAt   *time.Time
	// StartedAt and CompletedAt are when the task's own process ran: on
	// Kubernetes the task container's start and finish, so time spent waiting
	// for a node or pulling the image doesn't count and StartedAt is nil until
	// the container runs. Only an ended Job whose pod is gone falls back to the
	// Job's own start and completion.
	StartedAt   *time.Time
	CompletedAt *time.Time
}

// Done reports whether the task reached a terminal state.
func (s *Status) Done() bool {
	return s != nil && (s.State == StateSucceeded || s.State == StateFailed)
}

// Executor runs tasks.
type Executor interface {
	// Kind returns KindKubernetes or KindProcess.
	Kind() string
	// Submit starts (or queues) a task. It returns ErrAlreadyExists if a task
	// with the same name is still known, and ErrQueueFull if the process
	// executor's queue is full.
	Submit(ctx context.Context, t Task) error
	// Status returns the task's state, or ErrNotFound.
	Status(ctx context.Context, name string) (*Status, error)
	// Cancel stops the task and forgets it; later Status calls return
	// ErrNotFound, matching a deleted Kubernetes Job.
	Cancel(ctx context.Context, name string) error
	// Healthy reports whether the executor can accept work.
	Healthy(ctx context.Context) error
	// Close stops background work. Running process tasks are killed.
	Close() error
}

var (
	dns1123Label     = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`)
	dns1123Subdomain = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)
)

// ValidateName checks that name can be a Job name and a directory prefix.
func ValidateName(name string) error {
	if len(name) == 0 || len(name) > 63 || !dns1123Label.MatchString(name) {
		return fmt.Errorf("task name %q must be a DNS-1123 label (lowercase letters, digits and '-', at most 63 characters)", name)
	}
	return nil
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func validateTask(t *Task) error {
	if err := ValidateName(t.Name); err != nil {
		return err
	}
	if len(t.Command) == 0 || t.Command[0] == "" {
		return fmt.Errorf("task %s has no command", t.Name)
	}
	for _, e := range t.Env {
		if !envName.MatchString(e.Name) {
			return fmt.Errorf("task %s: invalid environment variable name %q", t.Name, e.Name)
		}
	}
	return nil
}

// EnvFromMap converts a map to a sorted EnvVar list (stable Job specs).
func EnvFromMap(m map[string]string) []EnvVar {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]EnvVar, 0, len(keys))
	for _, k := range keys {
		out = append(out, EnvVar{Name: k, Value: m[k]})
	}
	return out
}

func copyMap(m map[string]string) map[string]string {
	if m == nil {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func timePtr(t time.Time) *time.Time { return &t }
