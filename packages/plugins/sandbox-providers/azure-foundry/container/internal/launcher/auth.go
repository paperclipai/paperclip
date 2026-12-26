package launcher

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// HeaderLauncherSignature carries "t=<unixSec>,v1=<hex(HMAC-SHA256(secret, ts\nsessionId\nop))>"
	// so Paperclip authenticates requests without sending the plaintext secret.
	HeaderLauncherSignature = "X-Paperclip-Launcher-Signature"
	// HeaderLauncherToken carries a direct shared secret token (accepted for manual curl diagnostics).
	HeaderLauncherToken = "X-Paperclip-Launcher-Token"
	// HeaderSignature carries hex(HMAC-SHA256(secret, timestamp + "." + body)).
	HeaderSignature = "X-Paperclip-Signature"
	// HeaderTimestamp carries unix seconds for replay protection on body-signed requests.
	HeaderTimestamp = "X-Paperclip-Timestamp"
	// maxSignatureSkew bounds replay window (±300s) for HMAC-signed requests.
	maxSignatureSkew = 5 * time.Minute
)

// Authenticator enforces fail-closed control-plane authentication on /invocations
// and WebSocket upgrades.
type Authenticator struct {
	secret                    string
	trustFoundryPlatform      bool
	allowUnauthenticatedLocal bool
}

func NewAuthenticator(secret string, trustFoundryPlatform bool, allowUnauthenticatedLocal bool) *Authenticator {
	return &Authenticator{
		secret:                    strings.TrimSpace(secret),
		trustFoundryPlatform:      trustFoundryPlatform,
		allowUnauthenticatedLocal: allowUnauthenticatedLocal,
	}
}

func extractRequestSessionID(r *http.Request) string {
	if sid := strings.TrimSpace(r.URL.Query().Get("agent_session_id")); sid != "" {
		return sid
	}
	if sid := strings.TrimSpace(r.Header.Get("x-agent-session-id")); sid != "" {
		return sid
	}
	return strings.TrimSpace(r.Header.Get("x-ms-agent-session-id"))
}

func (a *Authenticator) VerifyHTTP(r *http.Request, body []byte) bool {
	return a.VerifyHTTPWithOp(r, body, extractRequestSessionID(r), "ws")
}

func (a *Authenticator) VerifyHTTPWithOp(r *http.Request, body []byte, sessionID, op string) bool {
	if a.secret == "" {
		if a.allowUnauthenticatedLocal {
			return true
		}
		if a.trustFoundryPlatform {
			return hasFoundryPlatformIdentityHeader(r)
		}
		return false
	}

	// 1. Short-lived HMAC-SHA256 request signature ("t=<ts>,v1=<hex>").
	if sigHeader := strings.TrimSpace(r.Header.Get(HeaderLauncherSignature)); sigHeader != "" {
		if a.VerifyRequestSignature(sigHeader, sessionID, op) {
			return true
		}
		// WebSocket secret headers may be generated without session binding (`sessionId=""`).
		if op == "ws" && sessionID != "" && a.VerifyRequestSignature(sigHeader, "", "ws") {
			return true
		}
	}

	// 2. Direct token in dedicated header (manual operator curl tests).
	if token := strings.TrimSpace(r.Header.Get(HeaderLauncherToken)); token != "" {
		if constantTimeEqual(token, a.secret) {
			return true
		}
	}

	// 3. Bearer token in Authorization header (direct local / BYO-AKS curl calls).
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		token := strings.TrimSpace(auth[7:])
		if constantTimeEqual(token, a.secret) {
			return true
		}
	}

	// 4. Timestamped HMAC-SHA256 signature over request body.
	sigHex := strings.TrimSpace(r.Header.Get(HeaderSignature))
	tsRaw := strings.TrimSpace(r.Header.Get(HeaderTimestamp))
	if sigHex != "" && tsRaw != "" {
		if ts, err := strconv.ParseInt(tsRaw, 10, 64); err == nil {
			skew := time.Since(time.Unix(ts, 0))
			if skew < 0 {
				skew = -skew
			}
			if skew <= maxSignatureSkew {
				mac := hmac.New(sha256.New, []byte(a.secret))
				mac.Write([]byte(tsRaw))
				mac.Write([]byte("."))
				mac.Write(body)
				if gotBytes, decErr := hex.DecodeString(sigHex); decErr == nil && hmac.Equal(gotBytes, mac.Sum(nil)) {
					return true
				}
			}
		}
	}

	return false
}

// VerifyRequestSignature verifies "t=<unixSec>,v1=<hex>" computed as
// HMAC-SHA256(secret, "<unixSec>\n<sessionId>\n<op>") within a ±300s window.
func (a *Authenticator) VerifyRequestSignature(rawSig, sessionID, op string) bool {
	if a.secret == "" {
		return a.allowUnauthenticatedLocal
	}
	trimmed := strings.TrimSpace(rawSig)
	if trimmed == "" {
		return false
	}

	var tsStr, v1Hex string
	for _, part := range strings.Split(trimmed, ",") {
		kv := strings.SplitN(strings.TrimSpace(part), "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "t":
			tsStr = strings.TrimSpace(kv[1])
		case "v1":
			v1Hex = strings.TrimSpace(kv[1])
		}
	}
	if tsStr == "" || v1Hex == "" {
		return false
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return false
	}
	skew := time.Since(time.Unix(ts, 0))
	if skew < 0 {
		skew = -skew
	}
	if skew > maxSignatureSkew {
		return false
	}

	gotBytes, err := hex.DecodeString(v1Hex)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(a.secret))
	mac.Write([]byte(tsStr))
	mac.Write([]byte("\n"))
	mac.Write([]byte(sessionID))
	mac.Write([]byte("\n"))
	mac.Write([]byte(op))
	return hmac.Equal(gotBytes, mac.Sum(nil))
}

// VerifyToken checks a direct shared secret token carried inside the JSON
// InvocationEnvelope (retained for manual curl diagnostics).
func (a *Authenticator) VerifyToken(token string) bool {
	if a.secret == "" {
		return a.allowUnauthenticatedLocal
	}
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return false
	}
	return constantTimeEqual(trimmed, a.secret)
}

func hasFoundryPlatformIdentityHeader(r *http.Request) bool {
	return strings.TrimSpace(r.Header.Get("x-ms-client-principal-id")) != "" ||
		strings.TrimSpace(r.Header.Get("x-ms-original-subject")) != "" ||
		strings.TrimSpace(r.Header.Get("x-ms-foundry-baggage")) != "" ||
		strings.TrimSpace(r.Header.Get("x-ms-agent-session-id")) != "" ||
		strings.TrimSpace(r.Header.Get("x-agent-session-id")) != ""
}

func constantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
