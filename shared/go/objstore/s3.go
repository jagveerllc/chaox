package objstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// s3Store talks to AWS S3 or any S3-compatible store (MinIO, Ceph, R2, ...)
// through minio-go. minio-go was chosen over the AWS SDK because it is a single
// small module built for S3-compatible endpoints (path-style addressing,
// custom endpoints, streaming multipart uploads) while still supporting the
// AWS credential chain, which keeps the static objstore helper small.
type s3Store struct {
	client *minio.Client
}

func newS3Store(_ context.Context, cfg Config) (Store, error) {
	host, secure, err := s3Endpoint(cfg.S3.Endpoint)
	if err != nil {
		return nil, err
	}
	var creds *credentials.Credentials
	if cfg.S3.AccessKeyID != "" {
		creds = credentials.NewStaticV4(cfg.S3.AccessKeyID, cfg.S3.SecretAccessKey, "")
	} else {
		// AWS_ACCESS_KEY_ID/..., shared credentials file, then IAM (IRSA web
		// identity, ECS task role, EC2 instance profile).
		creds = credentials.NewChainCredentials([]credentials.Provider{
			&credentials.EnvAWS{},
			&credentials.FileAWSCredentials{},
			&credentials.IAM{},
		})
	}
	lookup := minio.BucketLookupAuto
	if cfg.S3.ForcePathStyle {
		lookup = minio.BucketLookupPath
	}
	c, err := minio.New(host, &minio.Options{
		Creds:        creds,
		Secure:       secure,
		Region:       cfg.S3.Region,
		BucketLookup: lookup,
	})
	if err != nil {
		return nil, fmt.Errorf("s3: %w", err)
	}
	return &s3Store{client: c}, nil
}

// s3Endpoint turns S3_ENDPOINT into a host and TLS flag. An empty endpoint
// means AWS; an endpoint without a scheme is assumed to be https.
func s3Endpoint(raw string) (host string, secure bool, err error) {
	if raw == "" {
		return "s3.amazonaws.com", true, nil
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", false, fmt.Errorf("S3_ENDPOINT %q: %w", raw, err)
	}
	if u.Host == "" || (u.Path != "" && u.Path != "/") {
		return "", false, fmt.Errorf("S3_ENDPOINT %q must be scheme://host[:port] with no path", raw)
	}
	switch u.Scheme {
	case "http":
		return u.Host, false, nil
	case "https":
		return u.Host, true, nil
	default:
		return "", false, fmt.Errorf("S3_ENDPOINT %q must use http or https", raw)
	}
}

func (s *s3Store) Put(ctx context.Context, u URI, r io.Reader, size int64, contentType string) error {
	_, err := s.client.PutObject(ctx, u.Bucket, u.Key, r, size, minio.PutObjectOptions{ContentType: contentType})
	return s3Err("put", u, err)
}

func (s *s3Store) Get(ctx context.Context, u URI, w io.Writer) error {
	obj, err := s.client.GetObject(ctx, u.Bucket, u.Key, minio.GetObjectOptions{})
	if err != nil {
		return s3Err("get", u, err)
	}
	defer obj.Close()
	// GetObject is lazy; the first read surfaces NoSuchKey.
	if _, err := io.Copy(w, obj); err != nil {
		return s3Err("get", u, err)
	}
	return nil
}

func (s *s3Store) DeletePrefix(ctx context.Context, u URI) (int, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	objects := s.client.ListObjects(ctx, u.Bucket, minio.ListObjectsOptions{Prefix: u.Key, Recursive: true})
	n := 0
	for obj := range objects {
		if obj.Err != nil {
			return n, s3Err("list", u, obj.Err)
		}
		if err := s.client.RemoveObject(ctx, u.Bucket, obj.Key, minio.RemoveObjectOptions{}); err != nil {
			return n, s3Err("delete", URI{Scheme: SchemeS3, Bucket: u.Bucket, Key: obj.Key}, err)
		}
		n++
	}
	return n, nil
}

func (s *s3Store) MakeBucket(ctx context.Context, bucket string) (bool, error) {
	exists, err := s.client.BucketExists(ctx, bucket)
	if err != nil {
		return false, fmt.Errorf("s3 bucket %s: %w", bucket, err)
	}
	if exists {
		return false, nil
	}
	if err := s.client.MakeBucket(ctx, bucket, minio.MakeBucketOptions{}); err != nil {
		code := minio.ToErrorResponse(err).Code
		if code == "BucketAlreadyOwnedByYou" || code == "BucketAlreadyExists" {
			return false, nil
		}
		return false, fmt.Errorf("s3 make bucket %s: %w", bucket, err)
	}
	return true, nil
}

func (s *s3Store) Close() error { return nil }

func s3Err(op string, u URI, err error) error {
	if err == nil {
		return nil
	}
	switch minio.ToErrorResponse(err).Code {
	case "NoSuchKey", "NoSuchBucket", "NotFound":
		return fmt.Errorf("s3 %s %s: %w", op, u, ErrNotFound)
	}
	var resp minio.ErrorResponse
	if errors.As(err, &resp) && resp.StatusCode == 404 {
		return fmt.Errorf("s3 %s %s: %w", op, u, ErrNotFound)
	}
	return fmt.Errorf("s3 %s %s: %w", op, u, err)
}
