package dvcr

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

type SlotConstraint struct {
	Min int
	Max int
}

var (
	reMin = regexp.MustCompile(`min\s*=\s*(\d+)`)
	reMax = regexp.MustCompile(`max\s*=\s*(\d+)`)
)

func ParseSlotConstraint(spec string) SlotConstraint {
	c := SlotConstraint{Min: 0, Max: 0}
	if m := reMin.FindStringSubmatch(spec); len(m) == 2 {
		c.Min, _ = strconv.Atoi(m[1])
	}
	if m := reMax.FindStringSubmatch(spec); len(m) == 2 {
		c.Max, _ = strconv.Atoi(m[1])
	}
	return c
}

// VerifyContractOutput deterministically validates template membership, required slots, and bounds.
func VerifyContractOutput(parsed map[string]any, allowedTemplates []string, slotSpecs map[string]string) (bool, string) {
	if parsed == nil {
		return false, "invalid_json_output"
	}
	tpl, _ := parsed["template"].(string)
	tplAllowed := false
	for _, a := range allowedTemplates {
		if a == tpl {
			tplAllowed = true
			break
		}
	}
	if !tplAllowed {
		return false, fmt.Sprintf("unauthorized_template:%s", tpl)
	}

	slots, ok := parsed["slots"].(map[string]any)
	if !ok {
		return false, "missing_slots_object"
	}

	for k := range slots {
		if _, declared := slotSpecs[k]; !declared {
			return false, fmt.Sprintf("unknown_slot:%s", k)
		}
	}

	for name, spec := range slotSpecs {
		raw, exists := slots[name]
		if !exists {
			return false, fmt.Sprintf("missing_slot:%s", name)
		}
		strVal, ok := raw.(string)
		if !ok {
			return false, fmt.Sprintf("slot_not_string:%s", name)
		}
		bounds := ParseSlotConstraint(spec)
		rLen := len([]rune(strings.TrimSpace(strVal)))
		if bounds.Min > 0 && rLen < bounds.Min {
			return false, fmt.Sprintf("slot_min_length:%s (%d < %d)", name, rLen, bounds.Min)
		}
		if bounds.Max > 0 && rLen > bounds.Max {
			return false, fmt.Sprintf("slot_max_length:%s (%d > %d)", name, rLen, bounds.Max)
		}
	}

	return true, ""
}
