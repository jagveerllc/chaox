package runs

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/objstore"
)

const dataSim = "3f2504e0-4f89-11d3-9a0c-0305e82c3301"

func shaOf(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

// dataFile is a valid data file of dataSim with these bytes, stored in mem.
func (h *harness) dataFile(t *testing.T, name string, content []byte) models.DataFile {
	t.Helper()
	sum := shaOf(content)
	key := "simulations/" + dataSim + "/data/" + sum
	if err := h.mem.Put(context.Background(), objstore.URI{Scheme: "s3", Bucket: "chaox", Key: key}, bytes.NewReader(content), int64(len(content)), ""); err != nil {
		t.Fatal(err)
	}
	return models.DataFile{Name: name, Size: int64(len(content)), Sha256: sum, Key: key}
}

func TestDataFilesReachTheWorkerInputWithoutTheirKeys(t *testing.T) {
	h := newHarness(t, nil)
	req := validRun()
	req.Data = []models.DataFile{h.dataFile(t, "cities.csv", []byte("a,b\n1,2\n")), h.dataFile(t, "w.npy", []byte{0x93, 'N'})}
	token := h.submit(t, req)
	input, err := h.m.Input(runTask, token)
	if err != nil {
		t.Fatal(err)
	}
	var got models.WorkerInput
	if err := json.Unmarshal(input, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Data) != 2 || got.Data[0].Name != "cities.csv" || got.Data[0].Size != 8 || got.Data[0].Sha256 != req.Data[0].Sha256 {
		t.Fatalf("input data = %+v", got.Data)
	}
	if strings.Contains(string(input), "simulations/") {
		t.Fatalf("the worker sees storage keys: %s", input)
	}
}

func TestDataRequestsAreValidated(t *testing.T) {
	h := newHarness(t, map[string]string{"MAX_DATA_FILES": "2", "MAX_DATA_BYTES": "10"})
	good := h.dataFile(t, "a.csv", []byte("1,2\n"))
	change := func(f func(*models.DataFile)) []models.DataFile {
		d := good
		f(&d)
		return []models.DataFile{d}
	}
	big := good
	big.Size = 7
	cases := map[string][]models.DataFile{
		"too many files":       {good, withName(good, "b.csv"), withName(good, "c.csv")},
		"too many bytes":       {big, withName(big, "b.csv")},
		"a path as the name":   {withName(good, "../a.csv")},
		"a directory":          {withName(good, "d/a.csv")},
		"a trailing line feed": {withName(good, "a.csv\n")},
		"ending in a dot":      {withName(good, "a.")},
		"a hidden name":        {withName(good, ".a")},
		"an empty name":        {withName(good, "")},
		"a name twice":         {good, good},
		"a negative size":      change(func(f *models.DataFile) { f.Size = -1 }),
		"an upper-case sha256": change(func(f *models.DataFile) { f.Sha256 = strings.ToUpper(f.Sha256) }),
		"another run's output": change(func(f *models.DataFile) { f.Key = "runs/" + runID + "/run.json" }),
		"another key layout":   change(func(f *models.DataFile) { f.Key = "simulations/" + dataSim + "/other/" + f.Sha256 }),
		"a traversal":          change(func(f *models.DataFile) { f.Key = "simulations/" + dataSim + "/data/../../runs/x" }),
		"a key for other bytes": change(func(f *models.DataFile) {
			f.Key = "simulations/" + dataSim + "/data/" + shaOf([]byte("x"))
		}),
		"an upper-case uuid": change(func(f *models.DataFile) {
			f.Key = "simulations/" + strings.ToUpper(dataSim) + "/data/" + f.Sha256
		}),
	}
	for name, data := range cases {
		req := validRun()
		req.Data = data
		var reqErr *RequestError
		if _, err := h.m.SubmitRun(context.Background(), req); !errors.As(err, &reqErr) {
			t.Errorf("run with %s: err = %v", name, err)
		}
		check := models.CheckRequest{CheckID: checkID, Source: "x = 1\n", Data: data}
		if _, err := h.m.Check(context.Background(), check); !errors.As(err, &reqErr) {
			t.Errorf("check with %s: err = %v", name, err)
		}
	}
	if len(h.exec.subs) != 0 {
		t.Fatalf("refused requests started %d tasks", len(h.exec.subs))
	}
}

func withName(f models.DataFile, name string) models.DataFile { f.Name = name; return f }

func TestDataFilesAreServedOnlyToTheirTaskAfterItsInput(t *testing.T) {
	h := newHarness(t, nil)
	content := []byte("name,pop\nA,1\n")
	req := validRun()
	req.Data = []models.DataFile{h.dataFile(t, "cities.csv", content)}
	token := h.submit(t, req)

	if _, _, err := h.m.DataFile(runTask, token, "cities.csv"); !errors.Is(err, ErrConflict) {
		t.Fatalf("before the input: %v", err)
	}
	if _, err := h.m.Input(runTask, token); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.m.DataFile(runTask, "cxr_wrong", "cities.csv"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("a wrong token: %v", err)
	}
	if _, _, err := h.m.DataFile(runTask, token, "other.csv"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a file the task doesn't have: %v", err)
	}
	u, size, err := h.m.DataFile(runTask, token, "cities.csv")
	if err != nil || size != int64(len(content)) || u.Key != req.Data[0].Key {
		t.Fatalf("DataFile = %v %d %v", u, size, err)
	}
	var out bytes.Buffer
	if err := h.m.SendData(context.Background(), u, size, &out); err != nil || !bytes.Equal(out.Bytes(), content) {
		t.Fatalf("SendData = %q, %v", out.Bytes(), err)
	}

	// Gone from storage: not found, nothing written. Another size: an error.
	missing := objstore.URI{Scheme: "s3", Bucket: "chaox", Key: "simulations/" + dataSim + "/data/" + shaOf([]byte("gone"))}
	out.Reset()
	if err := h.m.SendData(context.Background(), missing, 4, &out); !errors.Is(err, ErrNotFound) || out.Len() != 0 {
		t.Fatalf("a missing object: %v, wrote %d", err, out.Len())
	}
	out.Reset()
	if err := h.m.SendData(context.Background(), u, size-1, &out); err == nil || out.Len() != int(size-1) {
		t.Fatalf("a larger object: %v, wrote %d", err, out.Len())
	}
	out.Reset()
	if err := h.m.SendData(context.Background(), u, size+1, &out); err == nil {
		t.Fatal("a shorter object passed")
	}

	if err := h.m.Finish(runTask, token, models.WorkerFinish{ExitCode: 0}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.m.DataFile(runTask, token, "cities.csv"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("after the finish: %v", err)
	}
}

// The workspace emptyDir has room for the data files on top of the recording.
func TestWorkspaceSizeCoversTheData(t *testing.T) {
	cfg := testConfig(t, map[string]string{"RUN_MAX_OUTPUT_MB": "512", "MAX_DATA_BYTES": "104857600"})
	if got := cfg.Executor.Kubernetes.WorkspaceSizeLimit; got != "868Mi" {
		t.Fatalf("workspace size = %s, want 512 + 100 + 256 Mi", got)
	}
}
