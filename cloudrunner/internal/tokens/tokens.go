// Package tokens issues and checks the per-task tokens that run workers
// present to the cloudrunner.
//
// A token is 32 random bytes (256 bits) from crypto/rand, base64url-encoded
// with a "cxr_" prefix so it is recognisable in logs and secret scanners. The
// cloudrunner keeps only its SHA-256 digest, bound to one task, and compares
// digests in constant time. A token stops working when its task ends, is
// revoked, or passes its expiry; it never grants access to another task.
// A token issued without an expiry waits for Start, for tasks that may queue
// for longer than they run.
package tokens

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"strings"
	"time"
)

// Prefix starts every token.
const Prefix = "cxr_"

// ErrInvalid is returned for a wrong, expired or revoked token. Callers
// answer every case the same way, so a caller learns nothing from it.
var ErrInvalid = errors.New("invalid or expired task token")

// Token is the cloudrunner's record of one issued token.
type Token struct {
	digest  [sha256.Size]byte
	expires time.Time
	revoked bool
}

// New issues a token, valid until it is revoked or past the time that Start
// gives it. It returns the secret, which is handed to the task once and not
// kept, and the record that checks it.
func New() (string, *Token, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", nil, err
	}
	secret := Prefix + base64.RawURLEncoding.EncodeToString(b[:])
	return secret, &Token{digest: sha256.Sum256([]byte(secret))}, nil
}

// Check verifies presented at now. Callers serialise access to the Token.
func (t *Token) Check(presented string, now time.Time) error {
	if t == nil || presented == "" {
		return ErrInvalid
	}
	got := sha256.Sum256([]byte(presented))
	ok := subtle.ConstantTimeCompare(got[:], t.digest[:]) == 1
	if !ok || t.revoked || (!t.expires.IsZero() && !now.Before(t.expires)) {
		return ErrInvalid
	}
	return nil
}

// Revoke ends the token's validity for good.
func (t *Token) Revoke() { t.revoked = true }

// Start sets the token's expiry, once. Callers serialise access to the Token.
func (t *Token) Start(expires time.Time) {
	if t.expires.IsZero() {
		t.expires = expires
	}
}

// FromHeader extracts the token from an Authorization header value
// ("Bearer <token>").
func FromHeader(value string) string {
	scheme, token, ok := strings.Cut(strings.TrimSpace(value), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}
