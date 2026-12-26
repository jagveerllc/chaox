package runs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/chaox/cloudrunner/internal/config"
	"github.com/chaox/cloudrunner/internal/models"
	"github.com/chaox/shared/objstore"
)

// authLocked returns the task the token opens. Unknown tasks and wrong,
// expired or revoked tokens give the same error.
func (m *Manager) authLocked(name, token string) (*task, error) {
	t := m.tasks[name]
	if t == nil || t.token.Check(token, m.now()) != nil || t.final != nil {
		return nil, ErrUnauthorized
	}
	return t, nil
}

// uploadSlotWait is how long an upload waits for a slot before 503.
var uploadSlotWait = 30 * time.Second

// Authorize checks a worker's token before its request body is read: wrong,
// expired or revoked tokens, unknown and ended tasks are refused up front, so
// nobody without a token can make the cloudrunner buffer anything.
func (m *Manager) Authorize(name, token string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, err := m.authLocked(name, token)
	return err
}

// Input hands the task's input to its worker, once.
func (m *Manager) Input(name, token string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.authLocked(name, token)
	if err != nil {
		return nil, err
	}
	if t.inputClaimed {
		return nil, fmt.Errorf("%w: the input was already fetched", ErrConflict)
	}
	t.inputClaimed = true
	t.token.Start(m.now().Add(m.deadline(t.limits)))
	input := t.input
	t.input = nil
	t.claimOnce.Do(func() { close(t.claimed) })
	return input, nil
}

func (m *Manager) claimedLocked(name, token string) (*task, error) {
	t, err := m.authLocked(name, token)
	if err != nil {
		return nil, err
	}
	if !t.inputClaimed {
		return nil, fmt.Errorf("%w: fetch the input first", ErrConflict)
	}
	if t.finish != nil {
		return nil, fmt.Errorf("%w: the task has finished", ErrConflict)
	}
	return t, nil
}

// Progress records how many steps a run has completed.
func (m *Manager) Progress(name, token string, p models.WorkerProgress) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		return err
	}
	if p.StepsCompleted > t.steps {
		t.steps = p.StepsCompleted
	}
	return nil
}

// Upload stores one file of a run's recording under its output, after
// checking the name (C4 files only), the file's own cap and what is left of
// the run's budget. size is the request's Content-Length; body must hold
// exactly that many bytes. run.json commits the recording, so it is accepted
// last and only when it is valid. begin, if set, is called once the file has
// a slot, just before its body is read: the wait for a slot is not the
// worker's time.
func (m *Manager) Upload(ctx context.Context, name, token, path string, size int64, body io.Reader, begin func()) error {
	m.mu.Lock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	if t.kind == config.KindCheck {
		m.mu.Unlock()
		return fmt.Errorf("%w: checks upload no files", ErrBadUpload)
	}
	if _, done := t.uploaded[path]; done {
		// Before the other conflicts: run.json's second attempt finds the
		// recording it committed itself.
		m.mu.Unlock()
		return fmt.Errorf("%w: %s was already uploaded", ErrAlreadyUploaded, path)
	}
	limit := FileLimit(path, m.cfg.MaxOutputBytes)
	switch {
	case limit == 0:
		m.mu.Unlock()
		return fmt.Errorf("%w: %q is not a recording file (run.json, sim.py, metrics.csv, logs.jsonl, llm.jsonl, frames/NNNNNN.cxf.gz)", ErrBadUpload, path)
	case t.recording != nil:
		m.mu.Unlock()
		return fmt.Errorf("%w: the recording is already committed", ErrConflict)
	case t.uploading[path]:
		m.mu.Unlock()
		return fmt.Errorf("%w: %s is being uploaded", ErrConflict, path)
	case size < 0:
		m.mu.Unlock()
		return fmt.Errorf("%w: Content-Length is required", ErrBadUpload)
	case size > limit:
		m.mu.Unlock()
		return fmt.Errorf("%w: %s may be at most %d bytes", ErrTooLarge, path, limit)
	case t.used+size > m.cfg.MaxOutputBytes:
		m.mu.Unlock()
		return fmt.Errorf("%w: the run's output may be at most %d MB", ErrTooLarge, m.cfg.MaxOutputBytes>>20)
	}
	t.used += size
	t.uploading[path] = true
	uploaded := make(map[string]int64, len(t.uploaded))
	for k, v := range t.uploaded {
		uploaded[k] = v
	}
	dest := t.output
	dest.Key += "/" + path
	m.mu.Unlock()

	// A few uploads at a time: each may buffer a storage part in memory.
	var rec *recording
	select {
	case m.uploads <- struct{}{}:
		if begin != nil {
			begin()
		}
		rec, err = m.store1(ctx, dest, path, size, body, uploaded)
		<-m.uploads
	case <-time.After(uploadSlotWait):
		err = fmt.Errorf("%w: no upload slot came free", ErrBusy)
	case <-ctx.Done():
		err = ctx.Err()
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	delete(t.uploading, path)
	if err != nil {
		t.used -= size
		return err
	}
	if t.final != nil {
		// The run ended (cancelled) while this file was uploading, after its
		// partial output was removed: remove this file too.
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			_, _ = m.store.DeletePrefix(ctx, dest)
		}()
		return ErrUnauthorized
	}
	t.uploaded[path] = size
	if rec != nil {
		t.recording = rec
	}
	return nil
}

// store1 writes one upload. run.json is read whole and validated first.
func (m *Manager) store1(ctx context.Context, dest objstore.URI, path string, size int64, body io.Reader, uploaded map[string]int64) (*recording, error) {
	counted := &countingReader{r: io.LimitReader(body, size)}
	if path == RunJSON {
		data, err := io.ReadAll(counted)
		if err != nil {
			return nil, fmt.Errorf("%w: reading run.json: %v", ErrBadUpload, err)
		}
		if int64(len(data)) != size {
			return nil, fmt.Errorf("%w: run.json has %d of %d bytes", ErrBadUpload, len(data), size)
		}
		rec, err := parseRunJSON(data, uploaded)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidRecording, err)
		}
		if err := m.store.Put(ctx, dest, bytes.NewReader(data), size, "application/json"); err != nil {
			return nil, err
		}
		return rec, nil
	}
	if err := m.store.Put(ctx, dest, counted, size, objstore.ContentTypeFor(path)); err != nil {
		if counted.err != nil {
			return nil, fmt.Errorf("%w: %v", ErrBadUpload, counted.err)
		}
		return nil, err
	}
	if counted.n != size {
		return nil, fmt.Errorf("%w: %s has %d of %d bytes", ErrBadUpload, path, counted.n, size)
	}
	return nil, nil
}

var (
	// ErrInvalidRecording: run.json was refused (422).
	ErrInvalidRecording = errors.New("invalid recording")
	// ErrAlreadyUploaded: the file is stored (409); a worker retrying an
	// upload whose answer it lost can take this as success.
	ErrAlreadyUploaded = errors.New("already uploaded")
	// ErrBusy: no upload slot came free in time (503; the worker retries).
	ErrBusy = errors.New("busy")
)

// countingReader counts what it reads and keeps the body's read error.
type countingReader struct {
	r   io.Reader
	n   int64
	err error
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	if err != nil && err != io.EOF {
		c.err = err
	}
	return n, err
}

// DataFile is where one of the task's data files is (C16), for its worker:
// the task must have fetched its input and not finished, and name one of its
// files. Unknown names are ErrNotFound.
func (m *Manager) DataFile(name, token, file string) (objstore.URI, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		return objstore.URI{}, 0, err
	}
	ref, ok := t.data[file]
	if !ok {
		return objstore.URI{}, 0, fmt.Errorf("%w: the task has no data file %q", ErrNotFound, file)
	}
	return ref.uri, ref.size, nil
}

// SendData streams a data object into w: exactly size bytes, or an error. A
// missing object is ErrNotFound before anything is written (w sees nothing),
// so the caller can still answer 404; an object of another size fails the
// copy, and the worker's size and sha256 checks catch whatever arrived.
func (m *Manager) SendData(ctx context.Context, u objstore.URI, size int64, w io.Writer) error {
	limited := &exactWriter{w: w, left: size}
	if err := m.store.Get(ctx, u, limited); err != nil {
		if errors.Is(err, objstore.ErrNotFound) {
			return fmt.Errorf("%w: %v", ErrNotFound, err)
		}
		return err
	}
	if limited.left != 0 {
		return fmt.Errorf("data object %s is shorter than its %d bytes", u, size)
	}
	return nil
}

// exactWriter passes on at most left bytes and fails on more.
type exactWriter struct {
	w    io.Writer
	left int64
}

func (e *exactWriter) Write(p []byte) (int, error) {
	if int64(len(p)) > e.left {
		n, _ := e.w.Write(p[:e.left])
		e.left -= int64(n)
		return n, errors.New("the data object is larger than its size")
	}
	n, err := e.w.Write(p)
	e.left -= int64(n)
	return n, err
}

// CheckResult records a check's C5 result.
func (m *Manager) CheckResult(name, token string, result json.RawMessage) error {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(result, &obj); err != nil {
		return fmt.Errorf("%w: the check result must be a JSON object", ErrBadUpload)
	}
	if _, ok := obj["ok"]; !ok {
		return fmt.Errorf("%w: the check result has no \"ok\"", ErrBadUpload)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		return err
	}
	if t.kind != config.KindCheck {
		return fmt.Errorf("%w: only checks have a check result", ErrBadUpload)
	}
	if t.checkResult != nil {
		return fmt.Errorf("%w: the result was already posted", ErrConflict)
	}
	t.checkResult = append(json.RawMessage(nil), result...)
	t.signal()
	return nil
}

// Finish records the worker's last word; the token stops working.
func (m *Manager) Finish(name, token string, f models.WorkerFinish) error {
	if len(f.Error) > 0 {
		var obj map[string]json.RawMessage
		if json.Unmarshal(f.Error, &obj) != nil {
			return fmt.Errorf("%w: error must be a JSON object", ErrBadUpload)
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.claimedLocked(name, token)
	if err != nil {
		return err
	}
	if len(t.uploading) > 0 {
		return fmt.Errorf("%w: uploads are still in progress", ErrConflict)
	}
	t.finish = &f
	t.token.Revoke()
	t.signal()
	return nil
}
