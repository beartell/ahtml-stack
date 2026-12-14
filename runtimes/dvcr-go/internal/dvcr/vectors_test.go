package dvcr

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func loadVector(t *testing.T, name string, out any) {
	t.Helper()
	p := filepath.Join("..", "..", "..", "..", "conformance", "vectors", name)
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read vector %s: %v", name, err)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		t.Fatalf("parse vector %s: %v", name, err)
	}
}

func TestConformanceSlotParserVector(t *testing.T) {
	var vec struct {
		Cases []struct {
			Name             string            `json:"name"`
			AllowedTemplates []string          `json:"allowed_templates"`
			AllowedSlots     []string          `json:"allowed_slots"`
			Chunks           []string          `json:"chunks"`
			ExpectError      bool              `json:"expect_error"`
			ExpectTemplate   string            `json:"expect_template"`
			ExpectSlots      map[string]string `json:"expect_slots"`
			ExpectDeltaCount *int              `json:"expect_delta_count"`
		} `json:"cases"`
	}
	loadVector(t, "slot-parser.json", &vec)

	for _, c := range vec.Cases {
		slots := map[string]string{}
		deltaCount := 0
		tpl := ""
		p := NewIncrementalSlotParser(c.AllowedTemplates, c.AllowedSlots, func(d SlotDelta) {
			tpl = d.Template
			deltaCount++
			slots[d.Slot] += d.Chunk
		})
		var feedErr error
		for _, ch := range c.Chunks {
			if err := p.Feed(ch); err != nil {
				feedErr = err
				break
			}
		}
		if c.ExpectError {
			if feedErr == nil {
				t.Fatalf("%s: expected error, got nil", c.Name)
			}
			if c.ExpectDeltaCount != nil && deltaCount != *c.ExpectDeltaCount {
				t.Fatalf("%s: expected %d deltas, got %d", c.Name, *c.ExpectDeltaCount, deltaCount)
			}
		} else {
			if feedErr != nil {
				t.Fatalf("%s: unexpected error: %v", c.Name, feedErr)
			}
			if tpl != c.ExpectTemplate {
				t.Fatalf("%s: expected template %q, got %q", c.Name, c.ExpectTemplate, tpl)
			}
			if !reflect.DeepEqual(slots, c.ExpectSlots) {
				t.Fatalf("%s: slots mismatch:\ngot:  %#v\nwant: %#v", c.Name, slots, c.ExpectSlots)
			}
		}
	}
}

func TestConformanceDLPVector(t *testing.T) {
	var vec struct {
		Cases []struct {
			Name   string `json:"name"`
			Policy struct {
				Enabled bool     `json:"enabled"`
				Rules   []string `json:"rules"`
			} `json:"policy"`
			Input          any            `json:"input"`
			ExpectRedacted any            `json:"expect_redacted"`
			ExpectHits     map[string]int `json:"expect_hits"`
		} `json:"cases"`
	}
	loadVector(t, "dlp.json", &vec)

	for _, c := range vec.Cases {
		redacted, hits := RedactPayload(c.Input, DLPPolicy{
			Enabled: c.Policy.Enabled,
			Rules:   c.Policy.Rules,
		})
		if !reflect.DeepEqual(redacted, c.ExpectRedacted) {
			t.Fatalf("%s: redacted mismatch:\ngot:  %#v\nwant: %#v", c.Name, redacted, c.ExpectRedacted)
		}
		if !reflect.DeepEqual(hits, c.ExpectHits) {
			t.Fatalf("%s: hits mismatch:\ngot:  %#v\nwant: %#v", c.Name, hits, c.ExpectHits)
		}
	}
}

func TestConformanceApprovalHMACVector(t *testing.T) {
	var vec struct {
		Secret              string         `json:"secret"`
		Args                map[string]any `json:"args"`
		ExpectCanonicalJSON string         `json:"expect_canonical_json"`
		ExpectArgsSHA256    string         `json:"expect_args_sha256"`
		Context             struct {
			TxID      string `json:"txId"`
			CallID    string `json:"callId"`
			Tool      string `json:"tool"`
			ArgsHash  string `json:"argsHash"`
			Actor     string `json:"actor"`
			ExpiresAt int64  `json:"expiresAt"`
		} `json:"context"`
		ExpectApprovalToken string `json:"expect_approval_token"`
		VerifyCases         []struct {
			Name         string         `json:"name"`
			NowMs        int64          `json:"now_ms"`
			Override     map[string]any `json:"override"`
			ExpectOK     bool           `json:"expect_ok"`
			ExpectReason string         `json:"expect_reason"`
		} `json:"verify_cases"`
	}
	loadVector(t, "approval-hmac.json", &vec)

	gotCanon, err := CanonicalJSON(vec.Args)
	if err != nil {
		t.Fatalf("CanonicalJSON: %v", err)
	}
	if gotCanon != vec.ExpectCanonicalJSON {
		t.Fatalf("canonical mismatch:\ngot:  %s\nwant: %s", gotCanon, vec.ExpectCanonicalJSON)
	}
	if gotHash := HashArgs(vec.Args); gotHash != vec.ExpectArgsSHA256 {
		t.Fatalf("args_sha256 mismatch:\ngot:  %s\nwant: %s", gotHash, vec.ExpectArgsSHA256)
	}

	baseCtx := ApprovalContext{
		TxID:      vec.Context.TxID,
		CallID:    vec.Context.CallID,
		Tool:      vec.Context.Tool,
		ArgsHash:  vec.Context.ArgsHash,
		Actor:     vec.Context.Actor,
		ExpiresAt: vec.Context.ExpiresAt,
	}
	gotToken := SignApproval(baseCtx, vec.Secret)
	if gotToken != vec.ExpectApprovalToken {
		t.Fatalf("approval_token mismatch:\ngot:  %s\nwant: %s", gotToken, vec.ExpectApprovalToken)
	}

	for _, vc := range vec.VerifyCases {
		ctx := baseCtx
		tok := gotToken
		if v, ok := vc.Override["actor"].(string); ok {
			ctx.Actor = v
		}
		if v, ok := vc.Override["argsHash"].(string); ok {
			ctx.ArgsHash = v
		}
		if v, ok := vc.Override["token"].(string); ok {
			tok = v
		}
		ok, reason := VerifyApproval(tok, ctx, vec.Secret, vc.NowMs)
		if ok != vc.ExpectOK {
			t.Fatalf("%s: expected ok=%v, got %v (reason=%s)", vc.Name, vc.ExpectOK, ok, reason)
		}
		if vc.ExpectReason != "" && reason != vc.ExpectReason {
			t.Fatalf("%s: expected reason=%q, got %q", vc.Name, vc.ExpectReason, reason)
		}
	}
}

func TestConformanceToolValidatorVector(t *testing.T) {
	var vec struct {
		Schema map[string]any `json:"schema"`
		Cases  []struct {
			Name              string         `json:"name"`
			Args              map[string]any `json:"args"`
			ExpectOK          bool           `json:"expect_ok"`
			ExpectErrorFields []string       `json:"expect_error_fields"`
		} `json:"cases"`
	}
	loadVector(t, "tool-validator.json", &vec)

	for _, c := range vec.Cases {
		ok, errs := ValidateToolArgs(c.Args, vec.Schema)
		if ok != c.ExpectOK {
			t.Fatalf("%s: expected ok=%v, got %v (errs=%v)", c.Name, c.ExpectOK, ok, errs)
		}
		if !c.ExpectOK {
			joined := strings.Join(errs, " | ")
			for _, f := range c.ExpectErrorFields {
				if !strings.Contains(joined, f) {
					t.Fatalf("%s: missing expected error field %q in %q", c.Name, f, joined)
				}
			}
		}
	}
}
