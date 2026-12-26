package objstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	"google.golang.org/api/googleapi"
	"google.golang.org/api/option"
	storagev1 "google.golang.org/api/storage/v1"
)

// gcsStore uses Google's official Cloud Storage JSON API client
// (google.golang.org/api/storage/v1) with Application Default Credentials.
//
// It is used instead of cloud.google.com/go/storage because that SDK links gRPC
// and OpenTelemetry, which more than doubles the size of the objstore helper
// (37 MB against 19 MB) for no benefit to single-object transfers. Uploads are
// resumable in 16 MiB chunks and retried by the client library.
//
// STORAGE_EMULATOR_HOST (for example localhost:4443 for fake-gcs-server)
// points it at an emulator without authentication, like the other SDKs do.
type gcsStore struct {
	svc *storagev1.Service
}

func newGCSStore(ctx context.Context, _ Config) (Store, error) {
	opts := []option.ClientOption{option.WithScopes(storagev1.DevstorageReadWriteScope)}
	if host := os.Getenv("STORAGE_EMULATOR_HOST"); host != "" {
		if !strings.Contains(host, "://") {
			host = "http://" + host
		}
		opts = []option.ClientOption{
			option.WithEndpoint(strings.TrimRight(host, "/") + "/storage/v1/"),
			option.WithoutAuthentication(),
		}
	}
	svc, err := storagev1.NewService(ctx, opts...)
	if err != nil {
		return nil, fmt.Errorf("gcs: %w", err)
	}
	return &gcsStore{svc: svc}, nil
}

func (g *gcsStore) Put(ctx context.Context, u URI, r io.Reader, _ int64, contentType string) error {
	_, err := g.svc.Objects.Insert(u.Bucket, &storagev1.Object{Name: u.Key, ContentType: contentType}).
		Media(r, googleapi.ContentType(contentType)).
		Context(ctx).Do()
	return gcsErr("put", u, err)
}

func (g *gcsStore) Get(ctx context.Context, u URI, w io.Writer) error {
	resp, err := g.svc.Objects.Get(u.Bucket, u.Key).Context(ctx).Download()
	if err != nil {
		return gcsErr("get", u, err)
	}
	defer resp.Body.Close()
	if _, err := io.Copy(w, resp.Body); err != nil {
		return fmt.Errorf("gcs get %s: %w", u, err)
	}
	return nil
}

func (g *gcsStore) DeletePrefix(ctx context.Context, u URI) (int, error) {
	n := 0
	err := g.svc.Objects.List(u.Bucket).Prefix(u.Key).Fields("items(name),nextPageToken").
		Pages(ctx, func(page *storagev1.Objects) error {
			for _, o := range page.Items {
				err := g.svc.Objects.Delete(u.Bucket, o.Name).Context(ctx).Do()
				if err != nil && !isGCSNotFound(err) {
					return gcsErr("delete", URI{Scheme: SchemeGCS, Bucket: u.Bucket, Key: o.Name}, err)
				}
				n++
			}
			return nil
		})
	if err != nil {
		return n, gcsErr("list", u, err)
	}
	return n, nil
}

func (g *gcsStore) Close() error { return nil }

func isGCSNotFound(err error) bool {
	var apiErr *googleapi.Error
	return errors.As(err, &apiErr) && apiErr.Code == http.StatusNotFound
}

func gcsErr(op string, u URI, err error) error {
	if err == nil {
		return nil
	}
	if isGCSNotFound(err) || errors.Is(err, ErrNotFound) {
		return fmt.Errorf("gcs %s %s: %w", op, u, ErrNotFound)
	}
	return fmt.Errorf("gcs %s %s: %w", op, u, err)
}
