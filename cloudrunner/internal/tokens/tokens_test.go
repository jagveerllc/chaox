package tokens

import (
	"strings"
	"testing"
	"time"
)

func TestIssueAndCheck(t *testing.T) {
	now := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	secret, tok, err := New()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(secret, Prefix) || len(secret) != len(Prefix)+43 {
		t.Fatalf("secret = %q", secret)
	}
	if err := tok.Check(secret, now); err != nil {
		t.Fatalf("valid token refused: %v", err)
	}
	for name, presented := range map[string]string{
		"empty":          "",
		"truncated":      secret[:len(secret)-1],
		"one byte off":   secret[:len(secret)-1] + string(secret[len(secret)-1]^1),
		"with a newline": secret + "\n",
	} {
		if tok.Check(presented, now) == nil {
			t.Errorf("%s token accepted", name)
		}
	}
}

func TestTokensAreUniqueAndBoundToTheirTask(t *testing.T) {
	seen := map[string]bool{}
	var first *Token
	var firstSecret string
	for i := 0; i < 100; i++ {
		s, tok, err := New()
		if err != nil {
			t.Fatal(err)
		}
		if seen[s] {
			t.Fatal("duplicate token")
		}
		seen[s] = true
		if first == nil {
			first, firstSecret = tok, s
		} else if tok.Check(firstSecret, time.Now()) == nil {
			t.Fatal("one task's token opened another task")
		}
	}
	if first.Check(firstSecret, time.Now()) != nil {
		t.Fatal("first token refused")
	}
}

func TestExpiryAndRevocation(t *testing.T) {
	now := time.Now()
	secret, tok, _ := New()
	tok.Start(now.Add(time.Second))
	if tok.Check(secret, now.Add(time.Second)) == nil {
		t.Fatal("token valid at its expiry")
	}
	tok.Start(now.Add(time.Hour))
	if tok.Check(secret, now.Add(time.Second)) == nil {
		t.Fatal("Start moved an expiry that was set")
	}
	tok.Revoke()
	if tok.Check(secret, now) == nil {
		t.Fatal("revoked token accepted")
	}
	var missing *Token
	if missing.Check(secret, now) == nil {
		t.Fatal("nil token accepted")
	}
}

func TestFromHeader(t *testing.T) {
	for header, want := range map[string]string{
		"Bearer cxr_abc":   "cxr_abc",
		"bearer  cxr_abc ": "cxr_abc",
		"Basic cxr_abc":    "",
		"cxr_abc":          "",
		"":                 "",
	} {
		if got := FromHeader(header); got != want {
			t.Errorf("FromHeader(%q) = %q, want %q", header, got, want)
		}
	}
}

func TestStartSetsTheExpiry(t *testing.T) {
	now := time.Now()
	secret, tok, _ := New()
	if err := tok.Check(secret, now.Add(24*time.Hour)); err != nil {
		t.Fatalf("before its start: %v", err)
	}
	if tok.Check(secret+"x", now) == nil {
		t.Fatal("wrong token accepted before its start")
	}
	tok.Start(now.Add(time.Minute))
	if tok.Check(secret, now.Add(59*time.Second)) != nil || tok.Check(secret, now.Add(time.Minute)) == nil {
		t.Fatal("the expiry isn't the one Start set")
	}
}
