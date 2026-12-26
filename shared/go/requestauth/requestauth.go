// Package requestauth authenticates the backend's requests to the
// cloudrunner. It starts Jobs and sends signed callbacks on request, so
// without it any pod that can reach it could get a correctly signed
// "completed" callback for someone else's run, or read and cancel other
// users' runs.
//
// The backend signs every request except health checks with the shared
// secret (CALLBACK_SECRET here, CallbackAuth:SharedSecret on the backend):
//
//	X-Chaox-Timestamp: <Unix time in seconds>
//	X-Chaox-Signature: lowercase hex HMAC-SHA256(secret, METHOD "\n" TARGET "\n" TIMESTAMP "\n" BODY)
//
// METHOD is upper case, TARGET is the request target as sent on the request
// line (the path, plus "?" and the query when there is one), TIMESTAMP is
// the header's value and BODY the exact body bytes (empty for GET and
// DELETE). Requests more than MaxClockSkew away from the service's clock
// are rejected, and signatures are compared in constant time.
package requestauth

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Header names.
const (
	SignatureHeader = "X-Chaox-Signature"
	TimestampHeader = "X-Chaox-Timestamp"
)

// MaxClockSkew is how far a request's timestamp may be from the service's
// clock, either way.
const MaxClockSkew = time.Minute

// Sign returns the signature of a request.
func Sign(secret, method, target string, timestamp int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = io.WriteString(mac, strings.ToUpper(method)+"\n"+target+"\n"+strconv.FormatInt(timestamp, 10)+"\n")
	_, _ = mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// SignRequest sets the timestamp and signature headers on req, whose body
// is body. It is what the backend does; Go tests use it.
func SignRequest(req *http.Request, secret string, body []byte, now time.Time) {
	ts := now.Unix()
	req.Header.Set(TimestampHeader, strconv.FormatInt(ts, 10))
	req.Header.Set(SignatureHeader, Sign(secret, req.Method, target(req), ts, body))
}

// IsHealthCheck reports whether r is GET /health, /health/live or
// /health/ready, the only requests that need no signature.
func IsHealthCheck(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	switch r.URL.Path {
	case "/health", "/health/live", "/health/ready":
		return true
	}
	return false
}

// Verifier rejects unsigned and wrongly signed requests.
type Verifier struct {
	// Secret is the shared secret. An empty secret rejects every request.
	Secret string
	// MaxBody bounds the body that is read to check the signature; larger
	// bodies get 413.
	MaxBody int64
	// BodySlots bounds the bodies read at once to check signatures, so
	// requests that only look signed can hold at most BodySlots × MaxBody of
	// memory. A request waits up to SlotWait for a slot, then gets 503. Zero
	// means no bound.
	BodySlots int
	// SlotWait is how long a request waits for a body slot. Default 5 s.
	SlotWait time.Duration
	// BodyTimeout is the read deadline for a body, set on the connection
	// before the body is read and cleared after; a slower body gets 408.
	// Zero leaves the server's deadlines.
	BodyTimeout time.Duration
	// Exempt requests pass without a signature. Default: IsHealthCheck.
	Exempt func(*http.Request) bool
	// Now is the clock. Default: time.Now.
	Now func() time.Time
	// Error writes an error response. Default: a JSON {"error": message}.
	Error func(w http.ResponseWriter, status int, message string)
}

// Errors returned by Check.
var (
	ErrMissing   = errors.New("the request is not signed")
	ErrTimestamp = errors.New("the request timestamp is missing, malformed or outside the allowed window")
	ErrSignature = errors.New("the request signature is invalid")
	ErrNoSecret  = errors.New("the service has no shared secret configured")
)

// checkHeaders is Check without the body: the headers are present and the
// timestamp is within the window.
func (v *Verifier) checkHeaders(r *http.Request) error {
	if v.Secret == "" {
		return ErrNoSecret
	}
	sig, rawTS := r.Header.Get(SignatureHeader), r.Header.Get(TimestampHeader)
	if sig == "" && rawTS == "" {
		return ErrMissing
	}
	ts, err := strconv.ParseInt(strings.TrimSpace(rawTS), 10, 64)
	if err != nil {
		return ErrTimestamp
	}
	now := time.Now
	if v.Now != nil {
		now = v.Now
	}
	if skew := now().Sub(time.Unix(ts, 0)); skew > MaxClockSkew || skew < -MaxClockSkew {
		return ErrTimestamp
	}
	if len(strings.TrimSpace(sig)) != hex.EncodedLen(sha256.Size) {
		return ErrSignature
	}
	return nil
}

// Check verifies the headers of r against body.
func (v *Verifier) Check(r *http.Request, body []byte) error {
	if v.Secret == "" {
		return ErrNoSecret
	}
	sig := r.Header.Get(SignatureHeader)
	rawTS := r.Header.Get(TimestampHeader)
	if sig == "" && rawTS == "" {
		return ErrMissing
	}
	ts, err := strconv.ParseInt(strings.TrimSpace(rawTS), 10, 64)
	if err != nil {
		return ErrTimestamp
	}
	now := time.Now
	if v.Now != nil {
		now = v.Now
	}
	if skew := now().Sub(time.Unix(ts, 0)); skew > MaxClockSkew || skew < -MaxClockSkew {
		return ErrTimestamp
	}
	got, err := hex.DecodeString(strings.TrimSpace(sig))
	if err != nil {
		return ErrSignature
	}
	want, _ := hex.DecodeString(Sign(v.Secret, r.Method, target(r), ts, body))
	if !hmac.Equal(got, want) {
		return ErrSignature
	}
	return nil
}

// Wrap returns next behind the signature check. The body is read (up to
// MaxBody) to check it and handed to next unchanged.
func (v *Verifier) Wrap(next http.Handler) http.Handler {
	exempt := v.Exempt
	if exempt == nil {
		exempt = IsHealthCheck
	}
	writeError := v.Error
	if writeError == nil {
		writeError = func(w http.ResponseWriter, status int, message string) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"error":`+strconv.Quote(message)+`}`+"\n")
		}
	}
	var slots chan struct{}
	if v.BodySlots > 0 {
		slots = make(chan struct{}, v.BodySlots)
	}
	slotWait := v.SlotWait
	if slotWait <= 0 {
		slotWait = 5 * time.Second
	}
	// reject answers a request whose body is left unread and closes its
	// connection, so the server doesn't read the rest of the body first.
	reject := func(w http.ResponseWriter, status int, message string) {
		w.Header().Set("Connection", "close")
		writeError(w, status, message)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if exempt(r) {
			next.ServeHTTP(w, r)
			return
		}
		// Refuse a request without a well-formed, current signature before
		// reading its body: only then is the body read to check the HMAC.
		if err := v.checkHeaders(r); err != nil {
			reject(w, http.StatusUnauthorized, err.Error())
			return
		}
		if v.MaxBody > 0 && r.ContentLength > v.MaxBody {
			reject(w, http.StatusRequestEntityTooLarge, "request body too large")
			return
		}
		var body []byte
		if r.Body != nil && r.Body != http.NoBody {
			if slots != nil {
				timer := time.NewTimer(slotWait)
				select {
				case slots <- struct{}{}:
					timer.Stop()
				case <-timer.C:
					reject(w, http.StatusServiceUnavailable, "too many requests at once, try again")
					return
				case <-r.Context().Done():
					timer.Stop()
					return
				}
			}
			b, status, msg := v.readBody(w, r)
			if slots != nil {
				<-slots
			}
			if status != 0 {
				reject(w, status, msg)
				return
			}
			body = b
		}
		if err := v.Check(r, body); err != nil {
			writeError(w, http.StatusUnauthorized, err.Error())
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))
		next.ServeHTTP(w, r)
	})
}

// readBody reads the body within MaxBody and BodyTimeout. A non-zero status
// is the error to answer with.
func (v *Verifier) readBody(w http.ResponseWriter, r *http.Request) ([]byte, int, string) {
	var rc *http.ResponseController
	if v.BodyTimeout > 0 {
		rc = http.NewResponseController(w)
		if rc.SetReadDeadline(time.Now().Add(v.BodyTimeout)) != nil {
			rc = nil
		}
	}
	limited := r.Body
	if v.MaxBody > 0 {
		limited = http.MaxBytesReader(w, r.Body, v.MaxBody)
	}
	var b []byte
	var err error
	if v.MaxBody > 0 && r.ContentLength > 0 && r.ContentLength <= v.MaxBody {
		// One allocation of the announced size, bounded by MaxBody, not
		// ReadAll's growing copies. Without MaxBody nothing is allocated
		// on a client's word.
		b = make([]byte, r.ContentLength)
		_, err = io.ReadFull(limited, b)
	} else {
		b, err = io.ReadAll(limited)
	}
	if err != nil {
		var tooBig *http.MaxBytesError
		var netErr net.Error
		switch {
		case errors.As(err, &tooBig):
			return nil, http.StatusRequestEntityTooLarge, "request body too large"
		case errors.As(err, &netErr) && netErr.Timeout():
			return nil, http.StatusRequestTimeout, "the request body was too slow"
		}
		return nil, http.StatusBadRequest, "could not read the request body"
	}
	if rc != nil {
		// Cleared once read, so the handler's context never depends on it
		// (net/http also clears it when it starts its background read).
		_ = rc.SetReadDeadline(time.Time{})
	}
	return b, 0, ""
}

// target is the request target as sent on the request line.
func target(r *http.Request) string {
	if r.RequestURI != "" && strings.HasPrefix(r.RequestURI, "/") {
		return r.RequestURI
	}
	return r.URL.RequestURI()
}
