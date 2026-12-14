package dvcr

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type jwkKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
}

type jwksDoc struct {
	Keys []jwkKey `json:"keys"`
}

// OIDCVerifier verifies RS256 OIDC JWTs using Go stdlib crypto/rsa with zero external dependencies.
type OIDCVerifier struct {
	JWKSPath     string
	JWKSURL      string
	Issuer       string
	Audience     string
	CacheTTL     time.Duration
	ClockSkewSec int64

	mu       sync.RWMutex
	keys     []jwkKey
	cachedAt time.Time
	pubCache map[string]*rsa.PublicKey
	client   *http.Client
}

func NewOIDCVerifier(jwksPath, jwksURL, issuer, audience string) *OIDCVerifier {
	return &OIDCVerifier{
		JWKSPath:     strings.TrimSpace(jwksPath),
		JWKSURL:      strings.TrimSpace(jwksURL),
		Issuer:       strings.TrimSpace(issuer),
		Audience:     strings.TrimSpace(audience),
		CacheTTL:     5 * time.Minute,
		ClockSkewSec: 5,
		pubCache:     map[string]*rsa.PublicKey{},
		client:       &http.Client{Timeout: 10 * time.Second},
	}
}

func (v *OIDCVerifier) loadJWKS(force bool) ([]jwkKey, error) {
	v.mu.RLock()
	if !force && len(v.keys) > 0 && time.Since(v.cachedAt) < v.CacheTTL {
		out := v.keys
		v.mu.RUnlock()
		return out, nil
	}
	v.mu.RUnlock()

	var raw []byte
	var err error
	if v.JWKSPath != "" {
		raw, err = os.ReadFile(v.JWKSPath)
		if err != nil {
			return nil, err
		}
	} else if v.JWKSURL != "" {
		resp, err := v.client.Get(v.JWKSURL)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, errors.New("jwks_fetch_failed")
		}
		var doc jwksDoc
		if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
			return nil, err
		}
		return v.storeKeys(doc.Keys), nil
	} else {
		return nil, errors.New("jwks_source_not_configured")
	}

	var doc jwksDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return v.storeKeys(doc.Keys), nil
}

func (v *OIDCVerifier) storeKeys(in []jwkKey) []jwkKey {
	var rsaKeys []jwkKey
	for _, k := range in {
		if k.Kty == "RSA" && k.N != "" && k.E != "" {
			rsaKeys = append(rsaKeys, k)
		}
	}
	v.mu.Lock()
	v.keys = rsaKeys
	v.cachedAt = time.Now()
	v.pubCache = map[string]*rsa.PublicKey{}
	v.mu.Unlock()
	return rsaKeys
}

func jwkToPublicKey(k jwkKey) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(k.N)
	if err != nil {
		return nil, err
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(k.E)
	if err != nil {
		return nil, err
	}
	eVal := 0
	for _, b := range eBytes {
		eVal = (eVal << 8) | int(b)
	}
	if eVal <= 1 {
		return nil, errors.New("invalid_rsa_exponent")
	}
	return &rsa.PublicKey{
		N: new(big.Int).SetBytes(nBytes),
		E: eVal,
	}, nil
}

func (v *OIDCVerifier) resolveKey(kid string) (*rsa.PublicKey, error) {
	keys, err := v.loadJWKS(false)
	if err != nil {
		return nil, err
	}
	match := findKey(keys, kid)
	if match == nil && v.JWKSURL != "" {
		keys, err = v.loadJWKS(true)
		if err != nil {
			return nil, err
		}
		match = findKey(keys, kid)
	}
	if match == nil {
		return nil, nil
	}
	cacheID := match.Kid
	if cacheID == "" {
		cacheID = match.N[:min(16, len(match.N))]
	}
	v.mu.RLock()
	if pk, ok := v.pubCache[cacheID]; ok {
		v.mu.RUnlock()
		return pk, nil
	}
	v.mu.RUnlock()

	pk, err := jwkToPublicKey(*match)
	if err != nil {
		return nil, err
	}
	v.mu.Lock()
	v.pubCache[cacheID] = pk
	v.mu.Unlock()
	return pk, nil
}

func findKey(keys []jwkKey, kid string) *jwkKey {
	if kid != "" {
		for i := range keys {
			if keys[i].Kid == kid && (keys[i].Use == "" || keys[i].Use == "sig") {
				return &keys[i]
			}
		}
		return nil
	}
	var sigs []*jwkKey
	for i := range keys {
		if keys[i].Use == "" || keys[i].Use == "sig" {
			sigs = append(sigs, &keys[i])
		}
	}
	if len(sigs) == 1 {
		return sigs[0]
	}
	return nil
}

func matchAudience(aud any, expected string) bool {
	if expected == "" {
		return true
	}
	switch a := aud.(type) {
	case string:
		return a == expected
	case []any:
		for _, item := range a {
			if s, ok := item.(string); ok && s == expected {
				return true
			}
		}
	}
	return false
}

func sanitizeActor(s string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(s) {
		if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
			if b.Len() >= 120 {
				break
			}
		}
	}
	return strings.TrimSpace(b.String())
}

// VerifyJWT validates an RS256 Bearer token and returns (ok, actor, reason).
func (v *OIDCVerifier) VerifyJWT(token string, nowSec int64) (bool, string, string) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return false, "", "malformed_jwt"
	}

	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return false, "", "malformed_jwt"
	}
	payBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false, "", "malformed_jwt"
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return false, "", "malformed_jwt"
	}

	var hdr map[string]any
	var claims map[string]any
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return false, "", "malformed_jwt"
	}
	if err := json.Unmarshal(payBytes, &claims); err != nil {
		return false, "", "malformed_jwt"
	}

	// Strictly enforce RS256 (reject none, HS256, etc.)
	if alg, _ := hdr["alg"].(string); alg != "RS256" {
		return false, "", "unsupported_alg"
	}

	kid, _ := hdr["kid"].(string)
	pubKey, err := v.resolveKey(kid)
	if err != nil {
		return false, "", err.Error()
	}
	if pubKey == nil {
		return false, "", "unknown_signing_key"
	}

	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pubKey, crypto.SHA256, digest[:], sigBytes); err != nil {
		return false, "", "invalid_jwt_signature"
	}

	expF, ok := toFloat64(claims["exp"])
	if !ok {
		return false, "", "missing_exp_claim"
	}
	if nowSec > int64(expF)+v.ClockSkewSec {
		return false, "", "token_expired"
	}

	if nbfRaw, exists := claims["nbf"]; exists {
		nbfF, ok := toFloat64(nbfRaw)
		if !ok {
			return false, "", "invalid_nbf_claim"
		}
		if nowSec+v.ClockSkewSec < int64(nbfF) {
			return false, "", "token_not_active"
		}
	}

	if v.Issuer != "" {
		if iss, _ := claims["iss"].(string); iss != v.Issuer {
			return false, "", "invalid_issuer"
		}
	}

	if v.Audience != "" && !matchAudience(claims["aud"], v.Audience) {
		return false, "", "invalid_audience"
	}

	actor := ""
	for _, field := range []string{"preferred_username", "email", "sub"} {
		if s, ok := claims[field].(string); ok {
			if cleaned := sanitizeActor(s); cleaned != "" {
				actor = cleaned
				break
			}
		}
	}
	if actor == "" {
		return false, "", "missing_subject"
	}

	return true, actor, ""
}

// AuthenticateRequest parses Authorization: Bearer <jwt> and verifies it.
func (v *OIDCVerifier) AuthenticateRequest(r *http.Request) (bool, string, string) {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) < 8 || !strings.EqualFold(auth[:7], "Bearer ") {
		return false, "", "missing_bearer_token"
	}
	return v.VerifyJWT(strings.TrimSpace(auth[7:]), time.Now().Unix())
}
