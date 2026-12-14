package dvcr

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
)

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, !math.IsNaN(n) && !math.IsInf(n, 0)
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		return 0, false
	}
}

func matchesType(v any, expected string) bool {
	switch expected {
	case "string":
		_, ok := v.(string)
		return ok
	case "number":
		_, ok := toFloat64(v)
		return ok
	case "integer":
		f, ok := toFloat64(v)
		return ok && math.Trunc(f) == f
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "object":
		_, ok := v.(map[string]any)
		return ok
	default:
		return true
	}
}

func validateNode(val any, schema map[string]any, fieldPath string, errors *[]string) {
	if schema == nil {
		return
	}

	if expectedType, ok := schema["type"].(string); ok && expectedType != "" {
		if !matchesType(val, expectedType) {
			*errors = append(*errors, fmt.Sprintf("%s: expected type '%s'", fieldPath, expectedType))
			return
		}
	}

	if enumVals, ok := schema["enum"].([]any); ok && len(enumVals) > 0 {
		found := false
		for _, ev := range enumVals {
			if fmt.Sprint(ev) == fmt.Sprint(val) {
				found = true
				break
			}
		}
		if !found {
			*errors = append(*errors, fmt.Sprintf("%s: value '%v' not in enum", fieldPath, val))
		}
	}

	if s, ok := val.(string); ok {
		runeLen := len([]rune(s))
		if minL, ok := toFloat64(schema["minLength"]); ok && float64(runeLen) < minL {
			*errors = append(*errors, fmt.Sprintf("%s: minLength %v violated (%d)", fieldPath, minL, runeLen))
		}
		if maxL, ok := toFloat64(schema["maxLength"]); ok && float64(runeLen) > maxL {
			*errors = append(*errors, fmt.Sprintf("%s: maxLength %v violated (%d)", fieldPath, maxL, runeLen))
		}
	}

	if f, ok := toFloat64(val); ok {
		if minV, ok := toFloat64(schema["minimum"]); ok && f < minV {
			*errors = append(*errors, fmt.Sprintf("%s: minimum %v violated (%v)", fieldPath, minV, f))
		}
		if maxV, ok := toFloat64(schema["maximum"]); ok && f > maxV {
			*errors = append(*errors, fmt.Sprintf("%s: maximum %v violated (%v)", fieldPath, maxV, f))
		}
	}

	if obj, ok := val.(map[string]any); ok {
		props, _ := schema["properties"].(map[string]any)
		if reqRaw, ok := schema["required"]; ok {
			var reqList []string
			switch rl := reqRaw.(type) {
			case []any:
				for _, item := range rl {
					if s, ok := item.(string); ok {
						reqList = append(reqList, s)
					}
				}
			case []string:
				reqList = rl
			}
			for _, reqKey := range reqList {
				v, exists := obj[reqKey]
				isMissing := !exists || v == nil
				if !isMissing {
					if sv, ok := v.(string); ok && strings.TrimSpace(sv) == "" {
						if ps, ok := props[reqKey].(map[string]any); ok && ps["type"] == "string" {
							isMissing = true
						}
					}
				}
				if isMissing {
					*errors = append(*errors, fmt.Sprintf("%s.%s: required field missing", fieldPath, reqKey))
				}
			}
		}

		if addProps, ok := schema["additionalProperties"].(bool); ok && !addProps {
			for k := range obj {
				if _, declared := props[k]; !declared {
					*errors = append(*errors, fmt.Sprintf("%s.%s: additional property forbidden", fieldPath, k))
				}
			}
		}

		for k, psRaw := range props {
			if v, exists := obj[k]; exists && v != nil {
				if ps, ok := psRaw.(map[string]any); ok {
					validateNode(v, ps, fieldPath+"."+k, errors)
				}
			}
		}
	}

	if arr, ok := val.([]any); ok {
		if itemSchema, ok := schema["items"].(map[string]any); ok {
			for i, item := range arr {
				validateNode(item, itemSchema, fmt.Sprintf("%s[%d]", fieldPath, i), errors)
			}
		}
	}
}

// ValidateToolArgs validates LLM-produced tool arguments against a JSON Schema.
func ValidateToolArgs(args map[string]any, schema map[string]any) (bool, []string) {
	if args == nil {
		return false, []string{"args: must be a JSON object"}
	}
	if schema == nil {
		return true, nil
	}
	var errs []string
	validateNode(args, schema, "args", &errs)
	return len(errs) == 0, errs
}
