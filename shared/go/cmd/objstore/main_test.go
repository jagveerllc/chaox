package main

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/chaox/shared/objstore"
)

// buckets fails a number of times, like a store that is still starting.
type buckets struct {
	failures int
	calls    int
	made     []string
}

func (b *buckets) MakeBucket(_ context.Context, u objstore.URI) (bool, error) {
	b.calls++
	if b.calls <= b.failures {
		return false, errors.New("connection refused")
	}
	b.made = append(b.made, u.String())
	return true, nil
}

func call(store *buckets, args ...string) (code int, stdout, stderr string) {
	var out, errs bytes.Buffer
	code = run(context.Background(), args, store, 10*time.Millisecond, &out, &errs)
	return code, out.String(), errs.String()
}

func TestMakeBucket(t *testing.T) {
	store := &buckets{}
	code, stdout, stderr := call(store, "mb", "s3://chaox")
	if code != exitOK || len(store.made) != 1 || store.made[0] != "s3://chaox" || !strings.Contains(stdout, "chaox: created") {
		t.Fatalf("exit %d, made %v: %s%s", code, store.made, stdout, stderr)
	}
}

func TestMakeBucketRetriesWhileTheStoreStarts(t *testing.T) {
	store := &buckets{failures: 3}
	if code, _, stderr := call(store, "mb", "--retry-for", "5s", "s3://chaox"); code != exitOK || store.calls != 4 ||
		!strings.Contains(stderr, "retrying") {
		t.Fatalf("exit %d after %d calls: %s", code, store.calls, stderr)
	}
	// Without --retry-for, one attempt.
	store = &buckets{failures: 1}
	if code, _, _ := call(store, "mb", "s3://chaox"); code != exitError || store.calls != 1 {
		t.Fatalf("exit %d after %d calls", code, store.calls)
	}
	// It gives up when the time is over.
	store = &buckets{failures: 1000}
	if code, _, _ := call(store, "mb", "--retry-for", "100ms", "s3://chaox"); code != exitError || store.calls > 20 {
		t.Fatalf("exit %d after %d calls", code, store.calls)
	}
}

func TestUsage(t *testing.T) {
	for _, args := range [][]string{{}, {"bogus"}, {"mb"}, {"mb", "s3://a-bucket", "s3://another"}, {"mb", "--bogus"}} {
		if code, _, _ := call(&buckets{}, args...); code != exitUsage {
			t.Errorf("%v: exit %d, want %d", args, code, exitUsage)
		}
	}
	if code, _, _ := call(&buckets{}, "mb", "ftp://x/y"); code != exitError {
		t.Errorf("bad scheme: exit %d", code)
	}
	if code, stdout, _ := call(&buckets{}, "version"); code != exitOK || strings.TrimSpace(stdout) != version {
		t.Errorf("version: exit %d %q", code, stdout)
	}
}
