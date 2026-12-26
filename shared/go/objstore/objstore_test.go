package objstore

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestParse(t *testing.T) {
	cases := []struct {
		in      string
		want    URI
		wantErr bool
	}{
		{in: "gs://chaox-artifacts/runs/abc/frames/000000.cxf.gz", want: URI{"gs", "chaox-artifacts", "runs/abc/frames/000000.cxf.gz"}},
		{in: "s3://chaox/runs/1/events.json", want: URI{"s3", "chaox", "runs/1/events.json"}},
		{in: "S3://chaox/runs/1/", want: URI{"s3", "chaox", "runs/1/"}},
		{in: "gs://bucket", want: URI{"gs", "bucket", ""}},
		{in: "gs://bucket/", want: URI{"gs", "bucket", ""}},
		{in: "http://bucket/key", wantErr: true},
		{in: "bucket/key", wantErr: true},
		{in: "s3://", wantErr: true},
		{in: "s3://UPPER/key", wantErr: true},
		{in: "s3://ok-bucket/../etc", wantErr: true},
		{in: "s3://ok-bucket/a/./b", wantErr: true},
		{in: "s3://ok-bucket/a\nb", wantErr: true},
	}
	for _, c := range cases {
		got, err := Parse(c.in)
		if c.wantErr {
			if err == nil {
				t.Errorf("Parse(%q) = %+v, want error", c.in, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("Parse(%q): %v", c.in, err)
			continue
		}
		if got != c.want {
			t.Errorf("Parse(%q) = %+v, want %+v", c.in, got, c.want)
		}
	}
}

func TestURIStringAndJoin(t *testing.T) {
	u := MustParse("s3://chaox/runs/abc")
	if got := u.Join("run.json").String(); got != "s3://chaox/runs/abc/run.json" {
		t.Fatalf("Join = %s", got)
	}
	if got := MustParse("gs://bkt/").Join("/runs/", "x/").String(); got != "gs://bkt/runs/x" {
		t.Fatalf("Join = %s", got)
	}
}

func TestValidateKeyPrefix(t *testing.T) {
	for _, ok := range []string{"runs/abc", "runs/1", "runs/1/frames"} {
		if err := ValidateKeyPrefix(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "/", "/abs", "a/../b", "..", "a/./b"} {
		if err := ValidateKeyPrefix(bad); err == nil {
			t.Errorf("%q should be rejected", bad)
		}
	}
}

func lookup(env map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := env[k]; return v, ok }
}

func TestConfigFromEnvDefaults(t *testing.T) {
	cfg, err := ConfigFromLookup(lookup(nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Provider != "gcs" || cfg.Scheme() != "gs" || cfg.Bucket != "" {
		t.Fatalf("defaults: %+v", cfg)
	}
	if cfg.S3.Region != "us-east-1" || !cfg.S3.ForcePathStyle {
		t.Fatalf("s3 defaults: %+v", cfg.S3)
	}
}

func TestConfigFromEnvS3(t *testing.T) {
	cfg, err := ConfigFromLookup(lookup(map[string]string{
		"STORAGE_PROVIDER":     "S3",
		"STORAGE_BUCKET":       "chaox",
		"S3_ENDPOINT":          "http://minio:9000",
		"S3_REGION":            "eu-west-1",
		"S3_ACCESS_KEY_ID":     "key",
		"S3_SECRET_ACCESS_KEY": "secret",
		"S3_FORCE_PATH_STYLE":  "false",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Scheme() != "s3" || cfg.Bucket != "chaox" || cfg.S3.Endpoint != "http://minio:9000" ||
		cfg.S3.Region != "eu-west-1" || cfg.S3.ForcePathStyle {
		t.Fatalf("cfg = %+v", cfg)
	}
	u, err := cfg.URI("", "runs/1/run.json")
	if err != nil || u.String() != "s3://chaox/runs/1/run.json" {
		t.Fatalf("URI = %v, %v", u, err)
	}
	if cfg.S3.SecretAccessKey != "secret" {
		t.Fatal("the secret key is read")
	}
}

func TestConfigFromEnvErrors(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"provider":   {"STORAGE_PROVIDER": "azure"},
		"path style": {"S3_FORCE_PATH_STYLE": "maybe"},
		"half keys":  {"S3_ACCESS_KEY_ID": "only-id"},
		"bucket":     {"STORAGE_BUCKET": "Bad_Bucket!"},
	} {
		if _, err := ConfigFromLookup(lookup(env)); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
	cfg, _ := ConfigFromLookup(lookup(nil))
	if _, err := cfg.URI("", "x"); err == nil {
		t.Error("URI without any bucket must fail")
	}
}

func TestSchemeForProvider(t *testing.T) {
	for in, want := range map[string]string{"gcs": "gs", "GCS": "gs", "gs": "gs", "s3": "s3", " s3 ": "s3"} {
		got, err := SchemeForProvider(in)
		if err != nil || got != want {
			t.Errorf("SchemeForProvider(%q) = %q, %v", in, got, err)
		}
	}
	if _, err := SchemeForProvider("minio"); err == nil {
		t.Error("minio is not a provider (use s3)")
	}
}

func TestS3Endpoint(t *testing.T) {
	cases := map[string]struct {
		host   string
		secure bool
		err    bool
	}{
		"":                       {"s3.amazonaws.com", true, false},
		"http://minio:9000":      {"minio:9000", false, false},
		"https://s3.example.com": {"s3.example.com", true, false},
		"storage.example.com":    {"storage.example.com", true, false},
		"http://minio:9000/path": {"", false, true},
		"ftp://x":                {"", false, true},
	}
	for in, want := range cases {
		host, secure, err := s3Endpoint(in)
		if want.err {
			if err == nil {
				t.Errorf("s3Endpoint(%q) want error", in)
			}
			continue
		}
		if err != nil || host != want.host || secure != want.secure {
			t.Errorf("s3Endpoint(%q) = %q %v %v", in, host, secure, err)
		}
	}
}

func TestClientRoutesBySchemeAndOpensLazily(t *testing.T) {
	gcs, s3 := NewMemoryStore(), NewMemoryStore()
	opened := map[string]int{}
	factory := func(name string, s *MemoryStore) Factory {
		return func(context.Context, Config) (Store, error) { opened[name]++; return s, nil }
	}
	c := NewWithFactories(Config{Provider: "s3"}, map[string]Factory{
		SchemeGCS: factory("gs", gcs),
		SchemeS3:  factory("s3", s3),
	})
	ctx := context.Background()
	if err := c.Put(ctx, MustParse("s3://bkt/k"), strings.NewReader("s3 data"), 7, "text/plain"); err != nil {
		t.Fatal(err)
	}
	if opened["gs"] != 0 {
		t.Fatal("GCS must not be opened until a gs:// URI is used")
	}
	if err := c.Put(ctx, MustParse("gs://bkt/k"), strings.NewReader("gcs data"), 8, "text/plain"); err != nil {
		t.Fatal(err)
	}
	if b, _ := s3.Bytes(MustParse("s3://bkt/k")); string(b) != "s3 data" {
		t.Fatalf("s3 got %q", b)
	}
	if b, _ := gcs.Bytes(MustParse("gs://bkt/k")); string(b) != "gcs data" {
		t.Fatalf("gcs got %q", b)
	}
	_ = c.Get(ctx, MustParse("s3://bkt/k"), io.Discard)
	if opened["s3"] != 1 {
		t.Fatalf("s3 opened %d times, want 1", opened["s3"])
	}
}

func TestClientDoesNotCacheFactoryErrors(t *testing.T) {
	calls := 0
	c := NewWithFactories(Config{}, map[string]Factory{
		SchemeGCS: func(context.Context, Config) (Store, error) {
			calls++
			if calls == 1 {
				return nil, errors.New("no credentials yet")
			}
			return NewMemoryStore(), nil
		},
	})
	u := MustParse("gs://bkt/k")
	if err := c.Get(context.Background(), u, io.Discard); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatal("first call should fail")
	}
	if err := c.Get(context.Background(), u, io.Discard); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second call: %v", err)
	}
}

func TestDeletePrefixRefusesBucketRoot(t *testing.T) {
	c := NewWithFactories(Config{}, map[string]Factory{SchemeS3: MemoryFactory(NewMemoryStore())})
	if _, err := c.DeletePrefix(context.Background(), MustParse("s3://bkt/")); err == nil {
		t.Fatal("deleting a whole bucket must be refused")
	}
}

func TestContentTypeFor(t *testing.T) {
	for name, want := range map[string]string{
		"runs/x/run.json":      "application/json",
		"logs.txt":             "text/plain; charset=utf-8",
		"runs/x/blob":          "application/octet-stream",
		"runs/x/sim.py":        "text/x-python; charset=utf-8",
		"runs/x/metrics.csv":   "text/csv; charset=utf-8",
		"runs/x/logs.jsonl":    "application/x-ndjson",
		"frames/000000.cxf.gz": "application/gzip",
	} {
		if got := ContentTypeFor(name); got != want {
			t.Errorf("ContentTypeFor(%q) = %q", name, got)
		}
	}
}
