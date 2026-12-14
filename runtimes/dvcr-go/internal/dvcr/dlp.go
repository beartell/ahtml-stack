package dvcr

import (
	"regexp"
	"strings"
)

// DLPPolicy configures server-side deterministic redaction rules.
type DLPPolicy struct {
	Enabled bool
	Rules   []string
}

var DefaultDLPRules = []string{"secret_token", "credit_card", "tr_tckn"}

var (
	reJWT       = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b`)
	reBearer    = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{12,}`)
	reAPIKey    = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,})\b`)
	reIBAN      = regexp.MustCompile(`(?i)\bTR(?:\s*\d){24}\b`)
	rePrivateIP = regexp.MustCompile(`\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b`)
	reCardCand  = regexp.MustCompile(`(?:\d[ -]?){12,18}\d`)
	reTCKNCand  = regexp.MustCompile(`[1-9]\d{10}`)
)

// IsValidTckn verifies official 11-digit Turkish national ID mod-10 checksums.
func IsValidTckn(digits string) bool {
	if len(digits) != 11 || digits[0] == '0' {
		return false
	}
	var d [11]int
	for i := 0; i < 11; i++ {
		c := digits[i]
		if c < '0' || c > '9' {
			return false
		}
		d[i] = int(c - '0')
	}
	oddSum := d[0] + d[2] + d[4] + d[6] + d[8]
	evenSum := d[1] + d[3] + d[5] + d[7]
	d10 := ((oddSum*7-evenSum)%10 + 10) % 10
	if d[9] != d10 {
		return false
	}
	sum10 := 0
	for i := 0; i < 10; i++ {
		sum10 += d[i]
	}
	return d[10] == sum10%10
}

// IsValidLuhn verifies credit card numbers (13-19 digits) using the Luhn algorithm.
func IsValidLuhn(raw string) bool {
	var digits []byte
	for i := 0; i < len(raw); i++ {
		if raw[i] >= '0' && raw[i] <= '9' {
			digits = append(digits, raw[i]-'0')
		}
	}
	if len(digits) < 13 || len(digits) > 19 {
		return false
	}
	sum := 0
	dbl := false
	for i := len(digits) - 1; i >= 0; i-- {
		n := int(digits[i])
		if dbl {
			n *= 2
			if n > 9 {
				n -= 9
			}
		}
		sum += n
		dbl = !dbl
	}
	return sum%10 == 0
}

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

func replaceDigitBounded(input string, re *regexp.Regexp, check func(string) bool, replacement string, onHit func()) string {
	locs := re.FindAllStringIndex(input, -1)
	if len(locs) == 0 {
		return input
	}
	var b strings.Builder
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if start < last {
			continue
		}
		if start > 0 && isASCIIDigit(input[start-1]) {
			continue
		}
		if end < len(input) && isASCIIDigit(input[end]) {
			continue
		}
		seg := input[start:end]
		if check(seg) {
			b.WriteString(input[last:start])
			b.WriteString(replacement)
			last = end
			onHit()
		}
	}
	b.WriteString(input[last:])
	return b.String()
}

func redactString(input string, rules map[string]bool, hits map[string]int) string {
	out := input

	if rules["secret_token"] {
		out = reJWT.ReplaceAllStringFunc(out, func(_ string) string {
			hits["secret_token"]++
			return "[REDACTED:SECRET]"
		})
		out = reBearer.ReplaceAllStringFunc(out, func(_ string) string {
			hits["secret_token"]++
			return "[REDACTED:SECRET]"
		})
		out = reAPIKey.ReplaceAllStringFunc(out, func(_ string) string {
			hits["secret_token"]++
			return "[REDACTED:SECRET]"
		})
	}

	if rules["iban"] {
		out = reIBAN.ReplaceAllStringFunc(out, func(_ string) string {
			hits["iban"]++
			return "[REDACTED:IBAN]"
		})
	}

	if rules["credit_card"] {
		out = replaceDigitBounded(out, reCardCand, func(seg string) bool {
			return IsValidLuhn(seg)
		}, "[REDACTED:CARD]", func() {
			hits["credit_card"]++
		})
	}

	if rules["tr_tckn"] {
		out = replaceDigitBounded(out, reTCKNCand, func(seg string) bool {
			return IsValidTckn(seg)
		}, "[REDACTED:TCKN]", func() {
			hits["tr_tckn"]++
		})
	}

	if rules["private_ip"] {
		out = rePrivateIP.ReplaceAllStringFunc(out, func(_ string) string {
			hits["private_ip"]++
			return "[REDACTED:PRIVATE_IP]"
		})
	}

	return out
}

// RedactPayload recursively clones and redacts strings without mutating the original payload.
func RedactPayload(value any, policy DLPPolicy) (any, map[string]int) {
	hits := map[string]int{}
	if !policy.Enabled {
		return value, hits
	}
	ruleList := policy.Rules
	if len(ruleList) == 0 {
		ruleList = DefaultDLPRules
	}
	ruleSet := make(map[string]bool, len(ruleList))
	for _, r := range ruleList {
		ruleSet[r] = true
	}

	var walk func(any) any
	walk = func(node any) any {
		switch v := node.(type) {
		case string:
			return redactString(v, ruleSet, hits)
		case []any:
			cp := make([]any, len(v))
			for i, item := range v {
				cp[i] = walk(item)
			}
			return cp
		case map[string]any:
			cp := make(map[string]any, len(v))
			for k, val := range v {
				cp[k] = walk(val)
			}
			return cp
		default:
			return v
		}
	}

	return walk(value), hits
}
