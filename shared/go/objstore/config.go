package objstore

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Config is the storage part of the cross-service contract. The cloudrunner
// and the objstore CLI read the same variables:
//
//	STORAGE_PROVIDER      gcs (default) or s3; picks the scheme of URIs this service creates
//	STORAGE_BUCKET        default bucket for objects this service creates
//	S3_ENDPOINT           e.g. http://minio:9000; empty means AWS S3
//	S3_REGION             default us-east-1
//	S3_ACCESS_KEY_ID      static S3 credentials; empty falls back to the AWS chain
//	S3_SECRET_ACCESS_KEY
//	S3_FORCE_PATH_STYLE   default true (MinIO and most S3-compatible stores need it)
//
// GCS always uses Application Default Credentials (Workload Identity on GKE).
// URIs with either scheme are accepted regardless of STORAGE_PROVIDER.
type Config struct {
	Provider string
	Bucket   string
	S3       S3Config
}

// S3Config holds S3_* settings.
type S3Config struct {
	Endpoint        string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
}

// ConfigFromEnv reads the storage variables. It returns an error only for
// values that cannot be interpreted.
func ConfigFromEnv() (Config, error) {
	return ConfigFromLookup(os.LookupEnv)
}

// ConfigFromLookup is ConfigFromEnv with an injectable environment.
func ConfigFromLookup(lookup func(string) (string, bool)) (Config, error) {
	get := func(key, def string) string {
		if v, ok := lookup(key); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		return def
	}
	cfg := Config{
		Provider: strings.ToLower(get("STORAGE_PROVIDER", ProviderGCS)),
		Bucket:   get("STORAGE_BUCKET", ""),
		S3: S3Config{
			Endpoint:        get("S3_ENDPOINT", ""),
			Region:          get("S3_REGION", "us-east-1"),
			AccessKeyID:     get("S3_ACCESS_KEY_ID", ""),
			SecretAccessKey: get("S3_SECRET_ACCESS_KEY", ""),
			ForcePathStyle:  true,
		},
	}
	if _, err := SchemeForProvider(cfg.Provider); err != nil {
		return cfg, err
	}
	if v := get("S3_FORCE_PATH_STYLE", ""); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return cfg, fmt.Errorf("S3_FORCE_PATH_STYLE=%q is not a boolean", v)
		}
		cfg.S3.ForcePathStyle = b
	}
	if (cfg.S3.AccessKeyID == "") != (cfg.S3.SecretAccessKey == "") {
		return cfg, fmt.Errorf("set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither")
	}
	if cfg.Bucket != "" {
		if err := ValidateBucket(cfg.Bucket); err != nil {
			return cfg, fmt.Errorf("STORAGE_BUCKET: %w", err)
		}
	}
	return cfg, nil
}

// Scheme is the URI scheme for objects this service creates.
func (c Config) Scheme() string {
	s, err := SchemeForProvider(c.Provider)
	if err != nil {
		return SchemeGCS
	}
	return s
}

// URI builds a URI in the configured provider. An empty bucket falls back to
// STORAGE_BUCKET.
func (c Config) URI(bucket, key string) (URI, error) {
	if bucket == "" {
		bucket = c.Bucket
	}
	if bucket == "" {
		return URI{}, fmt.Errorf("no bucket given and STORAGE_BUCKET is not set")
	}
	if err := ValidateBucket(bucket); err != nil {
		return URI{}, err
	}
	if err := validateKey(key); err != nil {
		return URI{}, err
	}
	return URI{Scheme: c.Scheme(), Bucket: bucket, Key: strings.Trim(key, "/")}, nil
}
