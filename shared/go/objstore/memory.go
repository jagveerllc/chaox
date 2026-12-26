package objstore

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"sync"
)

// MemoryStore is an in-memory Store for tests.
type MemoryStore struct {
	mu      sync.Mutex
	objects map[string][]byte
}

// NewMemoryStore returns an empty store.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{objects: map[string][]byte{}}
}

// MemoryFactory returns a Factory that always yields s.
func MemoryFactory(s *MemoryStore) Factory {
	return func(context.Context, Config) (Store, error) { return s, nil }
}

// Keys lists stored URIs.
func (m *MemoryStore) Keys() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.objects))
	for k := range m.objects {
		out = append(out, k)
	}
	return out
}

// Bytes returns an object's content.
func (m *MemoryStore) Bytes(u URI) ([]byte, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, ok := m.objects[u.String()]
	return data, ok
}

func (m *MemoryStore) Put(_ context.Context, u URI, r io.Reader, _ int64, _ string) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[u.String()] = b
	return nil
}

func (m *MemoryStore) Get(_ context.Context, u URI, w io.Writer) error {
	m.mu.Lock()
	data, ok := m.objects[u.String()]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("get %s: %w", u, ErrNotFound)
	}
	_, err := io.Copy(w, bytes.NewReader(data))
	return err
}

// Delete removes one object, as if someone else did.
func (m *MemoryStore) Delete(_ context.Context, u URI) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.objects[u.String()]; !ok {
		return fmt.Errorf("delete %s: %w", u, ErrNotFound)
	}
	delete(m.objects, u.String())
	return nil
}

func (m *MemoryStore) DeletePrefix(_ context.Context, u URI) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	prefix := u.String()
	n := 0
	for k := range m.objects {
		if strings.HasPrefix(k, prefix) {
			delete(m.objects, k)
			n++
		}
	}
	return n, nil
}

// MakeBucket records nothing; memory buckets always exist.
func (m *MemoryStore) MakeBucket(context.Context, string) (bool, error) { return true, nil }

func (m *MemoryStore) Close() error { return nil }
