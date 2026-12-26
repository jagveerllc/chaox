package objstore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

// Integration tests run against real endpoints and are skipped by default.
//
//	OBJSTORE_IT_S3_URI=s3://bucket/prefix  plus S3_* variables (MinIO, AWS, ...)
//	OBJSTORE_IT_GCS_URI=gs://bucket/prefix plus ADC or STORAGE_EMULATOR_HOST
func TestIntegrationS3(t *testing.T)  { integration(t, "OBJSTORE_IT_S3_URI") }
func TestIntegrationGCS(t *testing.T) { integration(t, "OBJSTORE_IT_GCS_URI") }

func integration(t *testing.T, env string) {
	raw := os.Getenv(env)
	if raw == "" {
		t.Skipf("%s not set", env)
	}
	base, err := Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := ConfigFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	c := New(cfg)
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	if base.Scheme == SchemeS3 {
		if _, err := c.MakeBucket(ctx, base); err != nil {
			t.Fatal(err)
		}
		if created, err := c.MakeBucket(ctx, base); err != nil || created {
			t.Fatalf("second MakeBucket = %v, %v (want existing)", created, err)
		}
	}
	prefix := base.Join(fmt.Sprintf("it-%d", time.Now().UnixNano()))
	obj := prefix.Join("a.json")
	if err := c.Put(ctx, obj, strings.NewReader(`{"ok":true}`), -1, "application/json"); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := c.Get(ctx, obj, &buf); err != nil || buf.String() != `{"ok":true}` {
		t.Fatalf("Get = %q, %v", buf.String(), err)
	}
	if err := c.Put(ctx, prefix.Join("b.json"), strings.NewReader("{}"), 2, "application/json"); err != nil {
		t.Fatal(err)
	}
	if err := c.Get(ctx, prefix.Join("missing"), io.Discard); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a missing object: %v", err)
	}
	n, err := c.DeletePrefix(ctx, prefix)
	if err != nil || n != 2 {
		t.Fatalf("DeletePrefix = %d, %v", n, err)
	}
	if err := c.Get(ctx, obj, io.Discard); !errors.Is(err, ErrNotFound) {
		t.Fatalf("after the delete: %v", err)
	}
}
