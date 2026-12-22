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
	// HeaderLauncherToken carries a direct shared secret bearer/token.
	HeaderLauncherToken = "X-Paperclip-Launcher-Token"
	// HeaderSignature carries hex(HMAC-SHA256(secret, timestamp + "." + body)).
	HeaderSignature = "X-Paperclip-Signature"
	// HeaderTimestamp carries unix seconds for replay protection on signed requests.
	HeaderTimestamp = "X-Paperclip-Timestamp"
	// maxSignatureSkew bounds replay window for HMAC-signed requests.
	maxSignatureSkew = 5 * time.Minute
)

// Authenticator enforces fail-closed control-plane authentication on /invocations
// and WebSocket upgrades.
//
// When secret is configured, ONLY cryptographic/secret credentials (header token,
// Authorization bearer, HMAC signature, or in-body LauncherToken via VerifyToken)
// are accepted — platform headers never bypass a configured secret.
// When secret is empty, requests fail closed unless AllowUnauthenticatedLocal
// (explicit local test mode) or TrustFoundryPlatform (explicit operator opt-in
// for network-isolated Foundry ingress without a secret) is enabled.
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

func (a *Authenticator) VerifyHTTP(r *http.Request, body []byte) bool {
	if a.secret == "" {
		if a.allowUnauthenticatedLocal {
			return true
		}
		if a.trustFoundryPlatform {
			return hasFoundryPlatformIdentityHeader(r)
		}
		return false
	}

	// 1. Direct token in dedicated header (when upstream preserves custom headers).
	if token := strings.TrimSpace(r.Header.Get(HeaderLauncherToken)); token != "" {
		if constantTimeEqual(token, a.secret) {
			return true
		}
	}

	// 2. Bearer token in Authorization header (direct local / BYO-AKS calls).
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		token := strings.TrimSpace(auth[7:])
		if constantTimeEqual(token, a.secret) {
			return true
		}
	}

	// 3. Timestamped HMAC-SHA256 signature over request body.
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
				expected := hex.EncodeToString(mac.Sum(nil))
				if constantTimeEqual(strings.ToLower(sigHex), expected) {
					return true
				}
			}
		}
	}

	return false
}

// VerifyToken checks a direct shared secret token carried inside the JSON
// InvocationEnvelope (used when Azure Foundry's /invocations proxy strips custom
// HTTP headers).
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
