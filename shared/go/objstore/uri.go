// Package objstore reads and writes objects in Google Cloud Storage or any
// S3-compatible store. Objects are named by URIs whose scheme selects the
// provider: gs://bucket/key or s3://bucket/key.
package objstore

import (
	"fmt"
	"regexp"
	"strings"
)

// Schemes accepted in object URIs.
const (
	SchemeGCS = "gs"
	SchemeS3  = "s3"
)

// Storage providers accepted in STORAGE_PROVIDER.
const (
	ProviderGCS = "gcs"
	ProviderS3  = "s3"
)

// bucketPattern accepts the names that both GCS and S3 allow: lowercase
// letters, digits, dots, dashes and underscores, 3 to 222 characters.
var bucketPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$`)

// URI names an object (or, with an empty or slash-terminated key, a prefix).
type URI struct {
	Scheme string
	Bucket string
	Key    string
}

// Parse parses gs://bucket/key or s3://bucket/key. The key may be empty.
func Parse(raw string) (URI, error) {
	scheme, rest, ok := strings.Cut(raw, "://")
	if !ok {
		return URI{}, fmt.Errorf("object URI %q has no scheme (want gs:// or s3://)", raw)
	}
	scheme = strings.ToLower(scheme)
	if scheme != SchemeGCS && scheme != SchemeS3 {
		return URI{}, fmt.Errorf("object URI %q has unsupported scheme %q (want gs or s3)", raw, scheme)
	}
	bucket, key, _ := strings.Cut(rest, "/")
	if err := ValidateBucket(bucket); err != nil {
		return URI{}, fmt.Errorf("object URI %q: %w", raw, err)
	}
	if err := validateKey(key); err != nil {
		return URI{}, fmt.Errorf("object URI %q: %w", raw, err)
	}
	return URI{Scheme: scheme, Bucket: bucket, Key: key}, nil
}

// MustParse is Parse for constants in tests and examples.
func MustParse(raw string) URI {
	u, err := Parse(raw)
	if err != nil {
		panic(err)
	}
	return u
}

// String formats the URI as scheme://bucket/key.
func (u URI) String() string {
	if u.Key == "" {
		return u.Scheme + "://" + u.Bucket
	}
	return u.Scheme + "://" + u.Bucket + "/" + u.Key
}

// Join appends path elements to the key with single slashes.
func (u URI) Join(elem ...string) URI {
	parts := make([]string, 0, len(elem)+1)
	if k := strings.Trim(u.Key, "/"); k != "" {
		parts = append(parts, k)
	}
	for _, e := range elem {
		if e = strings.Trim(e, "/"); e != "" {
			parts = append(parts, e)
		}
	}
	u.Key = strings.Join(parts, "/")
	return u
}

// ValidateBucket rejects bucket names that neither provider accepts.
func ValidateBucket(bucket string) error {
	if !bucketPattern.MatchString(bucket) {
		return fmt.Errorf("invalid bucket name %q", bucket)
	}
	return nil
}

// ValidateKeyPrefix checks a relative object path such as runs/<id>.
// It must be non-empty, relative, and free of "." and ".." segments.
func ValidateKeyPrefix(p string) error {
	if strings.Trim(p, "/") == "" {
		return fmt.Errorf("object path must not be empty")
	}
	if strings.HasPrefix(p, "/") {
		return fmt.Errorf("object path %q must be relative", p)
	}
	return validateKey(p)
}

func validateKey(key string) error {
	if strings.ContainsAny(key, "\x00\r\n") {
		return fmt.Errorf("object key contains control characters")
	}
	for _, seg := range strings.Split(key, "/") {
		if seg == "." || seg == ".." {
			return fmt.Errorf("object key %q contains a %q segment", key, seg)
		}
	}
	return nil
}

// SchemeForProvider maps STORAGE_PROVIDER (gcs, s3) to a URI scheme (gs, s3).
func SchemeForProvider(provider string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case ProviderGCS, SchemeGCS:
		return SchemeGCS, nil
	case ProviderS3:
		return SchemeS3, nil
	default:
		return "", fmt.Errorf("unsupported storage provider %q (want gcs or s3)", provider)
	}
}
