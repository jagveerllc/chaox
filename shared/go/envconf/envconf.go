// Package envconf reads typed settings from environment variables and
// collects every problem, so a misconfigured service reports all of them at
// startup instead of one at a time.
package envconf

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Reader reads variables through Lookup.
type Reader struct {
	Lookup func(string) (string, bool)
	errs   []error
}

// Str returns the trimmed value, or def when unset or blank.
func (r *Reader) Str(key, def string) string {
	if v, ok := r.Lookup(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return def
}

// Int parses an integer.
func (r *Reader) Int(key string, def int) int {
	v := r.Str(key, "")
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		r.Fail("%s=%q is not an integer", key, v)
		return def
	}
	return n
}

// Bool parses a boolean.
func (r *Reader) Bool(key string, def bool) bool {
	v := r.Str(key, "")
	if v == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		r.Fail("%s=%q is not a boolean", key, v)
		return def
	}
	return b
}

// Seconds parses a non-negative number of seconds.
func (r *Reader) Seconds(key string, def int) time.Duration {
	n := r.Int(key, def)
	if n < 0 {
		r.Fail("%s must not be negative", key)
		n = def
	}
	return time.Duration(n) * time.Second
}

// List splits a comma-separated value, dropping blanks.
func (r *Reader) List(key string) []string {
	var out []string
	for _, s := range strings.Split(r.Str(key, ""), ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// OneOf lower-cases the value and checks it against allowed.
func (r *Reader) OneOf(key, def string, allowed ...string) string {
	v := strings.ToLower(r.Str(key, def))
	for _, a := range allowed {
		if v == a {
			return v
		}
	}
	r.Fail("%s=%q must be one of %s", key, v, strings.Join(allowed, ", "))
	return def
}

// Fail records a problem.
func (r *Reader) Fail(format string, args ...any) {
	r.errs = append(r.errs, fmt.Errorf(format, args...))
}

// Add records an error if it is not nil.
func (r *Reader) Add(err error) {
	if err != nil {
		r.errs = append(r.errs, err)
	}
}

// Err returns every recorded problem, or nil.
func (r *Reader) Err() error {
	if len(r.errs) == 0 {
		return nil
	}
	return fmt.Errorf("invalid configuration: %w", errors.Join(r.errs...))
}
