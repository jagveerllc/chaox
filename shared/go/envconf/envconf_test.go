package envconf

import (
	"strings"
	"testing"
	"time"
)

func reader(m map[string]string) *Reader {
	return &Reader{Lookup: func(k string) (string, bool) { v, ok := m[k]; return v, ok }}
}

func TestReader(t *testing.T) {
	r := reader(map[string]string{
		"S": " value ", "BLANK": "  ", "N": "42", "B": "true", "SEC": "90",
		"L": "a, b,,c", "ONE": "Process",
	})
	if r.Str("S", "d") != "value" || r.Str("BLANK", "d") != "d" || r.Str("MISSING", "d") != "d" {
		t.Fatal("Str")
	}
	if r.Int("N", 0) != 42 || !r.Bool("B", false) || r.Seconds("SEC", 0) != 90*time.Second {
		t.Fatal("numbers")
	}
	if got := r.List("L"); len(got) != 3 || got[2] != "c" {
		t.Fatalf("List = %v", got)
	}
	if r.OneOf("ONE", "kubernetes", "kubernetes", "process") != "process" {
		t.Fatal("OneOf")
	}
	if err := r.Err(); err != nil {
		t.Fatal(err)
	}
}

func TestReaderCollectsAllErrors(t *testing.T) {
	r := reader(map[string]string{"N": "x", "B": "maybe", "SEC": "-1", "ONE": "docker"})
	r.Int("N", 1)
	r.Bool("B", false)
	r.Seconds("SEC", 5)
	r.OneOf("ONE", "kubernetes", "kubernetes", "process")
	err := r.Err()
	if err == nil {
		t.Fatal("expected errors")
	}
	for _, want := range []string{"N=", "B=", "SEC must not", "ONE="} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not mention %q", err, want)
		}
	}
}
