package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/objstore"
)

// The end-to-end tests run real checks and runs through the process executor:
// the cloudrunner, the run worker (cloudrunner/worker) and the chaox runtime.
// They need a Python with both installed, for example:
//
//	uv venv /tmp/e2e --python 3.14
//	uv pip install --python /tmp/e2e/bin/python -r docker/runtime/requirements.txt
//	uv pip install --python /tmp/e2e/bin/python --no-deps ./runtime ./cloudrunner/worker
//	CHAOX_E2E_PYTHON=/tmp/e2e/bin/python go test ./internal/api -run E2E
func e2ePython(t *testing.T) string {
	t.Helper()
	python := os.Getenv("CHAOX_E2E_PYTHON")
	if python == "" {
		t.Skip("set CHAOX_E2E_PYTHON to a Python with chaox and chaox_worker installed to run the end-to-end tests")
	}
	if out, err := exec.Command(python, "-I", "-c", "import chaox, chaox_worker").CombinedOutput(); err != nil {
		t.Fatalf("CHAOX_E2E_PYTHON=%s can't import chaox and chaox_worker: %v\n%s", python, err, out)
	}
	return python
}

func e2eSetup(t *testing.T) *env {
	python := e2ePython(t)
	return setup(t, map[string]string{"WORKER_COMMAND": python + " -I -m chaox_worker", "RUN_MAX_OUTPUT_MB": "64"})
}

const boids = `import numpy as np
import chaox as cx

params = cx.params(n=cx.integer(50, min=2, max=500), speed=1.0)
cx.settings(steps=40, dt=0.1)


def setup(sim):
    sim.pos = sim.rng.uniform(0, 100, (sim.params.n, 2))
    sim.vel = sim.rng.normal(0, sim.params.speed, (sim.params.n, 2))


def step(sim, dt):
    sim.pos = (sim.pos + sim.vel * dt) % 100
    cx.points("flock", sim.pos, bounds=(0, 0, 100, 100))
    cx.metric("mean x", float(sim.pos[:, 0].mean()))
    if sim.step == 20 and sim.params.n == 13:
        raise ValueError("thirteen is unlucky")


def summary(sim):
    return {"mean_speed": float(np.linalg.norm(sim.vel, axis=1).mean())}
`

func e2eRun(t *testing.T, e *env, source string, change func(map[string]any)) models.RunStatus {
	t.Helper()
	req := runRequest(source)
	req["steps"], req["timeLimitSeconds"] = nil, 60
	if change != nil {
		change(req)
	}
	if code, body := e.do(t, "POST", "/run", req, true); code != http.StatusAccepted {
		t.Fatalf("POST /run: %d %s", code, body)
	}
	return e.calls.final(t)
}

func TestE2ECheck(t *testing.T) {
	e := e2eSetup(t)
	code, body := e.do(t, "POST", "/check", map[string]any{"checkId": checkID, "source": boids, "params": map[string]any{"n": 20}}, true)
	var res struct {
		OK       bool
		Problems []map[string]any
		Params   []struct{ Name string }
		Channels struct{ Order []string }
	}
	if code != http.StatusOK || json.Unmarshal(body, &res) != nil || !res.OK || len(res.Params) != 2 ||
		strings.Join(res.Channels.Order, ",") != "flock,mean x" {
		t.Fatalf("check: %d %s", code, body)
	}
	broken := "def setup(sim):\n    1 / 0\n\n\ndef step(sim, dt):\n    pass\n"
	_, body = e.do(t, "POST", "/check", map[string]any{"checkId": "11111111-2222-3333-4444-555555555555", "source": broken}, true)
	res.OK = true
	if json.Unmarshal(body, &res) != nil || res.OK || len(res.Problems) != 1 || res.Problems[0]["phase"] != "setup" ||
		!strings.Contains(res.Problems[0]["message"].(string), "ZeroDivisionError") {
		t.Fatalf("broken check: %s", body)
	}
}

func TestE2ERunRecordsAndCallsBack(t *testing.T) {
	e := e2eSetup(t)
	got := e2eRun(t, e, boids, nil)
	if got.Status != models.StatusCompleted || got.StepsCompleted != 40 || got.OutputURI != "s3://chaox/runs/"+runID ||
		!strings.Contains(string(got.Summary), "mean_speed") || got.DurationSeconds == nil {
		t.Fatalf("callback = %+v", got)
	}
	run := objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/run.json"}
	manifest, ok := e.mem.Bytes(run)
	if !ok {
		t.Fatalf("no run.json: %v", e.mem.Keys())
	}
	var m map[string]any
	_ = json.Unmarshal(manifest, &m)
	if m["format"] != "chaox-run/1" || m["seed"] != float64(1) || m["platform"] == "" {
		t.Fatalf("run.json = %s", manifest)
	}
	for _, name := range []string{"sim.py", "metrics.csv", "logs.jsonl", "frames/000000.cxf.gz"} {
		if _, ok := e.mem.Bytes(objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/" + name}); !ok {
			t.Errorf("missing %s: %v", name, e.mem.Keys())
		}
	}
}

func TestE2EFailedRunKeepsItsRecording(t *testing.T) {
	e := e2eSetup(t)
	got := e2eRun(t, e, boids, func(r map[string]any) { r["params"] = map[string]any{"n": 13} })
	if got.Status != models.StatusFailed || got.StepsCompleted != 20 || got.OutputURI == "" ||
		!strings.Contains(string(got.Error), "thirteen is unlucky") || !strings.Contains(string(got.Error), `"phase":"step"`) {
		t.Fatalf("callback = %+v %s", got, got.Error)
	}
}

func TestE2ERefusedParameters(t *testing.T) {
	e := e2eSetup(t)
	got := e2eRun(t, e, boids, func(r map[string]any) { r["params"] = map[string]any{"n": 100000} })
	// Nothing ran, so nothing is recorded; the status is failed (not error), with the C1 error.
	if got.Status != models.StatusFailed || got.OutputURI != "" || !strings.Contains(string(got.Error), `"phase":"params"`) ||
		len(e.mem.Keys()) != 0 {
		t.Fatalf("callback = %+v %s", got, got.Error)
	}
}

func TestE2ETimeLimits(t *testing.T) {
	// Checked between steps: the run stops with what it has.
	slow := strings.Replace(boids, "cx.settings(steps=40, dt=0.1)", "cx.settings(steps=100000, dt=0.1)", 1)
	slow = strings.Replace(slow, "def step(sim, dt):\n", "def step(sim, dt):\n    import time; time.sleep(0.01)\n", 1)
	e := e2eSetup(t)
	got := e2eRun(t, e, slow, func(r map[string]any) { r["timeLimitSeconds"] = 2 })
	if got.Status != models.StatusTimeLimit || got.StepsCompleted < 10 || got.OutputURI == "" {
		t.Fatalf("soft limit: %+v", got)
	}
	// A step that never returns: the worker stops it after a grace period.
	hang := strings.Replace(boids, "def step(sim, dt):\n", "def step(sim, dt):\n    while True:\n        pass\n", 1)
	e = e2eSetup(t)
	got = e2eRun(t, e, hang, func(r map[string]any) { r["timeLimitSeconds"] = 1 })
	if got.Status != models.StatusError || !strings.Contains(string(got.Error), "after the time limit") {
		t.Fatalf("hard limit: %+v %s", got, got.Error)
	}
}

// BILL F2: a run's code that ends its own process mid-run (any exit code,
// exit 3 "the runtime failed" included, or a signal) leaves no recording; it
// is the run's doing, so its error has phase "code", which the backend charges.
func TestE2ERunsThatEndThemselvesAreTheirOwnEnd(t *testing.T) {
	for _, tc := range []struct {
		name, step, more, want string
	}{
		{"os._exit(5)", "    if sim.step == 3:\n        import os; os._exit(5)\n", "", "exited with code 5 without a recording"},
		{"os._exit(0)", "    if sim.step == 3:\n        import os; os._exit(0)\n", "", "exited with code 0 without a recording"},
		{"SIGTERM to itself", "    if sim.step == 3:\n        import os, signal; os.kill(os.getpid(), signal.SIGTERM)\n", "", "killed by signal 15"},
		{"os.abort()", "    if sim.step == 3:\n        import os; os.abort()\n", "", "killed by signal 6"},
		{"os._exit(3)", "    if sim.step == 3:\n        import os; os._exit(3)\n", "", "the runtime failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := strings.Replace(boids, "def step(sim, dt):\n", "def step(sim, dt):\n"+tc.step, 1) + tc.more
			e := e2eSetup(t)
			got := e2eRun(t, e, source, nil)
			if got.Status != models.StatusError || !strings.Contains(string(got.Error), `"phase":"code"`) ||
				!strings.Contains(string(got.Error), tc.want) || got.DurationSeconds == nil {
				t.Fatalf("callback = %+v %s", got, got.Error)
			}
		})
	}
}

// A recording larger than the run may keep stops the simulation with chaox's
// own limit error (a failed run with what it recorded), not an upload refusal.
func TestE2ERecordingLimit(t *testing.T) {
	big := `import numpy as np
import chaox as cx

cx.settings(steps=60, dt=1.0)


def setup(sim):
    sim.pos = np.zeros((250_000, 2))


def step(sim, dt):
    sim.pos += 1
    cx.points("dust", sim.pos)
`
	e := e2eSetup(t) // RUN_MAX_OUTPUT_MB=64: 60 frames of 2 MB don't fit
	got := e2eRun(t, e, big, func(r map[string]any) { r["recordEvery"], r["params"] = 1, nil })
	if got.Status != models.StatusFailed || got.OutputURI == "" || !strings.Contains(string(got.Error), `"phase":"limit"`) {
		t.Fatalf("callback = %+v %s", got, got.Error)
	}
}

// cx.llm in a server run (C18): the simulation's batches go through the
// worker's bridge and the cloudrunner to the API (here the test's), and the
// recording keeps every call in llm.jsonl.
func TestE2ELLMCalls(t *testing.T) {
	agents := `import chaox as cx

cx.settings(steps=3, dt=1.0)
DECISION = {"type": "object", "properties": {"move": {"enum": ["left", "right"]}}, "required": ["move"]}


def setup(sim):
    sim.moves = []
    sim.codes = []


def step(sim, dt):
    answers = cx.llm_batch([f"agent {i} at step {sim.step}" for i in range(3)], system="s", schema=DECISION)
    sim.moves.append([a["move"] for a in answers])
    try:
        cx.llm("capped")
    except cx.LLMError as error:
        sim.codes.append(error.code)
    cx.metric("calls", len(sim.moves))


def summary(sim):
    return {"moves": sim.moves, "codes": sim.codes}
`
	e := e2eSetup(t)
	got := e2eRun(t, e, agents, func(r map[string]any) { r["params"] = nil })
	if got.Status != models.StatusCompleted || got.OutputURI == "" {
		t.Fatalf("callback = %+v %s", got, got.Error)
	}
	if !strings.Contains(string(got.Summary), `"moves":[["left","left","left"],["left","left","left"],["left","left","left"]]`) ||
		!strings.Contains(string(got.Summary), `"codes":["cap","cap","cap"]`) {
		t.Fatalf("summary = %s", got.Summary)
	}
	llm, ok := e.mem.Bytes(objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/llm.jsonl"})
	if !ok || strings.Count(string(llm), "\n") != 12 {
		t.Fatalf("llm.jsonl = %s (%v)", llm, e.mem.Keys())
	}
	e.calls.mu.Lock()
	defer e.calls.mu.Unlock()
	if len(e.calls.llm) != 6 || e.calls.llm[0].RunID != runID || len(e.calls.llm[0].Prompts) != 3 {
		t.Fatalf("forwarded %d batches: %+v", len(e.calls.llm), e.calls.llm)
	}
}

// A batch of non-ASCII prompts near the caps (64 prompts of 32,000
// characters of 3 bytes: about 6 MB of JSON) goes through the bridge as
// several requests, each within the worker port's MaxLLMBodyBytes, and the
// run's later calls still get answers.
func TestE2ELLMBatchLargerThanARequest(t *testing.T) {
	source := `import chaox as cx

cx.settings(steps=1, dt=1.0)


def setup(sim):
    sim.out = []


def step(sim, dt):
    answers = cx.llm_batch([f"agent {i:02} " + "€" * 31_991 for i in range(64)], system="s")
    sim.out.append(sum(a == '{"move": "left"}' for a in answers))
    sim.out.append(cx.llm("agent after the batch"))
    cx.metric("calls", len(sim.out))


def summary(sim):
    return {"out": sim.out}
`
	e := e2eSetup(t)
	got := e2eRun(t, e, source, func(r map[string]any) { r["params"] = nil })
	if got.Status != models.StatusCompleted || !strings.Contains(string(got.Summary), `"out":[64,`) {
		t.Fatalf("callback = %+v %s %s", got, got.Summary, got.Error)
	}
	e.calls.mu.Lock()
	defer e.calls.mu.Unlock()
	prompts := 0
	for _, batch := range e.calls.llm[:len(e.calls.llm)-1] {
		prompts += len(batch.Prompts)
	}
	last := e.calls.llm[len(e.calls.llm)-1]
	if len(e.calls.llm) < 4 || prompts != 64 || len(last.Prompts) != 1 || last.Prompts[0] != "agent after the batch" {
		t.Fatalf("forwarded %d batches, %d prompts before the last call", len(e.calls.llm), prompts)
	}
}

// dataSim reads a data file at the top level and in setup (C16), lists the
// files, and reports whether it can change them.
const dataSim = `import numpy as np
import chaox as cx

cx.settings(steps=3)
TABLE = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)


def setup(sim):
    sim.total = 0.0
    try:
        with open(cx.data("table.csv"), "a") as f:
            f.write("9,9\n")
        sim.writable = True
    except OSError:
        sim.writable = False


def step(sim, dt):
    sim.total += float(TABLE[:, 1].sum())
    cx.metric("total", sim.total)


def summary(sim):
    return {"rows": len(TABLE), "total": sim.total, "files": cx.data_files(), "writable": sim.writable}
`

func e2eData(t *testing.T, e *env, files map[string][]byte) []any {
	t.Helper()
	var data []any
	for name, content := range files {
		sum := sha256.Sum256(content)
		key := "simulations/3f2504e0-4f89-11d3-9a0c-0305e82c3301/data/" + hex.EncodeToString(sum[:])
		_ = e.mem.Put(t.Context(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: key}, bytes.NewReader(content), int64(len(content)), "")
		data = append(data, map[string]any{"name": name, "size": len(content), "sha256": hex.EncodeToString(sum[:]), "key": key})
	}
	return data
}

func TestE2EDataFiles(t *testing.T) {
	e := e2eSetup(t)
	table := []byte("x,y\n1,2\n3,4\n")
	data := e2eData(t, e, map[string][]byte{"table.csv": table, "notes.txt": []byte("hello\n")})

	// A check gets them: the top-level read passes.
	code, body := e.do(t, "POST", "/check", map[string]any{"checkId": checkID, "source": dataSim, "data": data}, true)
	if code != http.StatusOK || !strings.Contains(string(body), `"ok": true`) && !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("check with the files: %d %s", code, body)
	}
	// Without them the check fails on the missing file, and says which.
	_, body = e.do(t, "POST", "/check", map[string]any{"checkId": "11111111-2222-3333-4444-555555555555", "source": dataSim}, true)
	if !strings.Contains(string(body), `"data_file"`) || !strings.Contains(string(body), "table.csv") {
		t.Fatalf("check without the files: %s", body)
	}

	got := e2eRun(t, e, dataSim, func(r map[string]any) { r["data"], r["params"] = data, map[string]any{} })
	var summary struct {
		Rows     int
		Total    float64
		Files    []string
		Writable bool
	}
	if got.Status != models.StatusCompleted || json.Unmarshal(got.Summary, &summary) != nil ||
		summary.Rows != 2 || summary.Total != 18 || strings.Join(summary.Files, ",") != "notes.txt,table.csv" || summary.Writable {
		t.Fatalf("run = %+v %s", got, got.Summary)
	}
	manifest, _ := e.mem.Bytes(objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "runs/" + runID + "/run.json"})
	sum := sha256.Sum256(table)
	if !strings.Contains(string(manifest), hex.EncodeToString(sum[:])) {
		t.Fatalf("run.json doesn't list the files it had: %s", manifest)
	}
}

// A data file whose bytes changed in storage stops the run before its code.
func TestE2EDataFileThatChanged(t *testing.T) {
	e := e2eSetup(t)
	data := e2eData(t, e, map[string][]byte{"table.csv": []byte("x,y\n1,2\n")})
	key := data[0].(map[string]any)["key"].(string)
	_ = e.mem.Put(t.Context(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: key}, strings.NewReader("x,y\n5,6\n"), 8, "")
	got := e2eRun(t, e, dataSim, func(r map[string]any) { r["data"], r["params"] = data, map[string]any{} })
	if got.Status != models.StatusError || !strings.Contains(string(got.Error), "doesn't match its sha256") || got.OutputURI != "" {
		t.Fatalf("callback = %+v %s", got, got.Error)
	}
}
