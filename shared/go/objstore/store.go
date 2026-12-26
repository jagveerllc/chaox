package objstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"sync"
)

// ErrNotFound is returned when an object does not exist.
var ErrNotFound = errors.New("object not found")

// Store is implemented by each provider. All URIs passed to a provider have
// that provider's scheme; Client routes by scheme.
type Store interface {
	Put(ctx context.Context, u URI, r io.Reader, size int64, contentType string) error
	Get(ctx context.Context, u URI, w io.Writer) error
	// DeletePrefix removes every object whose key starts with u.Key and
	// returns how many were removed.
	DeletePrefix(ctx context.Context, u URI) (int, error)
	Close() error
}

// BucketMaker is implemented by providers that can create buckets.
type BucketMaker interface {
	// MakeBucket creates the bucket if it does not exist.
	MakeBucket(ctx context.Context, bucket string) (created bool, err error)
}

// Factory creates a provider store. It is called lazily, the first time a URI
// with that scheme is used, so a service configured for S3 never needs Google
// credentials unless it is handed a gs:// URI.
type Factory func(ctx context.Context, cfg Config) (Store, error)

// Client routes operations to GCS or S3 by URI scheme.
type Client struct {
	cfg       Config
	factories map[string]Factory

	mu     sync.Mutex
	stores map[string]Store
}

// New returns a Client using the official GCS SDK and minio-go for S3.
func New(cfg Config) *Client {
	return NewWithFactories(cfg, map[string]Factory{
		SchemeGCS: newGCSStore,
		SchemeS3:  newS3Store,
	})
}

// NewWithFactories lets tests substitute providers.
func NewWithFactories(cfg Config, factories map[string]Factory) *Client {
	return &Client{cfg: cfg, factories: factories, stores: map[string]Store{}}
}

func (c *Client) store(ctx context.Context, scheme string) (Store, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if s, ok := c.stores[scheme]; ok {
		return s, nil
	}
	f, ok := c.factories[scheme]
	if !ok {
		return nil, fmt.Errorf("no storage provider for scheme %q", scheme)
	}
	s, err := f(ctx, c.cfg)
	if err != nil {
		// Not cached: a transient credential failure must not stick.
		return nil, err
	}
	c.stores[scheme] = s
	return s, nil
}

// Put uploads r to u.
func (c *Client) Put(ctx context.Context, u URI, r io.Reader, size int64, contentType string) error {
	s, err := c.store(ctx, u.Scheme)
	if err != nil {
		return err
	}
	return s.Put(ctx, u, r, size, contentType)
}

// Get downloads u into w.
func (c *Client) Get(ctx context.Context, u URI, w io.Writer) error {
	s, err := c.store(ctx, u.Scheme)
	if err != nil {
		return err
	}
	return s.Get(ctx, u, w)
}

// DeletePrefix removes every object under u.
func (c *Client) DeletePrefix(ctx context.Context, u URI) (int, error) {
	if strings.Trim(u.Key, "/") == "" {
		return 0, fmt.Errorf("refusing to delete the whole bucket %s", u)
	}
	s, err := c.store(ctx, u.Scheme)
	if err != nil {
		return 0, err
	}
	return s.DeletePrefix(ctx, u)
}

// MakeBucket creates u's bucket if it is missing (S3 only; create GCS buckets
// with gcloud or Terraform, which know the project).
func (c *Client) MakeBucket(ctx context.Context, u URI) (bool, error) {
	s, err := c.store(ctx, u.Scheme)
	if err != nil {
		return false, err
	}
	m, ok := s.(BucketMaker)
	if !ok {
		return false, fmt.Errorf("creating %s:// buckets is not supported; create %q with your provider's tools", u.Scheme, u.Bucket)
	}
	return m.MakeBucket(ctx, u.Bucket)
}

// Close closes every provider that was opened.
func (c *Client) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var errs []error
	for k, s := range c.stores {
		errs = append(errs, s.Close())
		delete(c.stores, k)
	}
	return errors.Join(errs...)
}

// ContentTypeFor infers a content type from an object name.
func ContentTypeFor(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".json":
		return "application/json"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".py":
		return "text/x-python; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".jsonl":
		return "application/x-ndjson"
	case ".gz":
		// Stored as is: never Content-Encoding, so clients get the gzip bytes.
		return "application/gzip"
	default:
		return "application/octet-stream"
	}
}
