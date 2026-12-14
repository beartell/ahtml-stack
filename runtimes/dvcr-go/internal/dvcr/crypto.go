// Package dvcr implements the zero-dependency RFC-0001 v0.4 DVCR gateway core in pure Go stdlib.
package dvcr

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

// ApprovalContext holds the exact fields bound by an HMAC-SHA256 approval_token.
type ApprovalContext struct {
	TxID      string
	CallID    string
	Tool      string
	ArgsHash  string
	Actor     string
	ExpiresAt int64
}

func marshalNoEscape(v any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

// CanonicalJSON serializes arbitrary JSON values with lexicographically sorted object keys,
// matching JavaScript canonicalJson() bit-for-bit.
func CanonicalJSON(v any) (string, error) {
	if v == nil {
		return "null", nil
	}
	switch val := v.(type) {
	case bool:
		if val {
			return "true", nil
		}
		return "false", nil
	case string:
		return marshalNoEscape(val)
	case float64:
		return strconv.FormatFloat(val, 'f', -1, 64), nil
	case int:
		return strconv.Itoa(val), nil
	case int64:
		return strconv.FormatInt(val, 10), nil
	case json.Number:
		return val.String(), nil
	case []any:
		parts := make([]string, len(val))
		for i, item := range val {
			s, err := CanonicalJSON(item)
			if err != nil {
				return "", err
			}
			parts[i] = s
		}
		return "[" + strings.Join(parts, ",") + "]", nil
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			ks, err := marshalNoEscape(k)
			if err != nil {
				return "", err
			}
			vs, err := CanonicalJSON(val[k])
			if err != nil {
				return "", err
			}
			parts = append(parts, ks+":"+vs)
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		// Fallback via JSON round-trip to map/slice
		raw, err := json.Marshal(val)
		if err != nil {
			return "", err
		}
		var generic any
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&generic); err != nil {
			return "", err
		}
		return CanonicalJSON(generic)
	}
}

// HashArgs returns the deterministic SHA-256 hex digest of canonicalized tool arguments.
func HashArgs(args any) string {
	if args == nil {
		args = map[string]any{}
	}
	c, err := CanonicalJSON(args)
	if err != nil {
		c = "{}"
	}
	sum := sha256.Sum256([]byte(c))
	return hex.EncodeToString(sum[:])
}

func buildSigningPayload(ctx ApprovalContext) string {
	actor := ctx.Actor
	if actor == "" {
		actor = "anonymous"
	}
	payload := map[string]any{
		"txId":      ctx.TxID,
		"callId":    ctx.CallID,
		"tool":      ctx.Tool,
		"argsHash":  ctx.ArgsHash,
		"actor":     actor,
		"expiresAt": ctx.ExpiresAt,
	}
	c, _ := CanonicalJSON(payload)
	return c
}

// SignApproval produces the HMAC-SHA256 hex approval_token.
func SignApproval(ctx ApprovalContext, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(buildSigningPayload(ctx)))
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifyApproval checks expiration and compares approval_token in constant time.
func VerifyApproval(token string, ctx ApprovalContext, secret string, nowMs int64) (bool, string) {
	if token == "" || secret == "" {
		return false, "missing_approval_token"
	}
	if ctx.ExpiresAt <= 0 || nowMs > ctx.ExpiresAt {
		return false, "approval_token_expired"
	}
	expected := SignApproval(ctx, secret)
	if !hmac.Equal([]byte(token), []byte(expected)) {
		return false, "invalid_approval_signature"
	}
	return true, ""
}

// ResolveApprovalSecret returns APPROVAL_HMAC_SECRET or generates a 32-byte ephemeral secret.
func ResolveApprovalSecret() string {
	if s := strings.TrimSpace(os.Getenv("APPROVAL_HMAC_SECRET")); s != "" {
		return s
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		panic(fmt.Sprintf("failed to generate approval secret: %v", err))
	}
	return hex.EncodeToString(buf)
}
