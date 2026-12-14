package dvcr

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type ToolSpec struct {
	Name        string
	Description string
	Transport   string // "http" | "mcp"
	Endpoint    string
	Method      string
	MCPTool     string
	Effect      string // "read" | "write"
	Parameters  map[string]any
}

type Procedure struct {
	ID               string
	Version          string
	Mode             string
	ModelProfile     string
	Model            string
	Temperature      float64
	MaxTokens        int
	TimeoutMs        int
	MaxToolHops      int
	Instruction      string
	AllowedTemplates []string
	Slots            map[string]string
	DLP              DLPPolicy
	Tools            []ToolSpec
}

type rawTool struct {
	fields   map[string]any
	params   map[string]string
	required []string
}

// ParseCproc parses a .cproc TOML subset document with zero external dependencies.
func ParseCproc(input string, defaultModel string) (*Procedure, error) {
	p := &Procedure{
		Version:      "0.1",
		Mode:         "structured-slot",
		ModelProfile: "local-default",
		Model:        defaultModel,
		Temperature:  0.2,
		MaxTokens:    1024,
		TimeoutMs:    30000,
		MaxToolHops:  3,
		Slots:        map[string]string{},
		DLP:          DLPPolicy{Enabled: true, Rules: append([]string{}, DefaultDLPRules...)},
	}

	var rawTools []*rawTool
	var curTool *rawTool
	section := ""

	lines := strings.Split(strings.ReplaceAll(input, "\r\n", "\n"), "\n")
	for i := 0; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		if strings.HasPrefix(line, "[[") && strings.HasSuffix(line, "]]") {
			section = strings.TrimSpace(line[2 : len(line)-2])
			if section == "tools" {
				curTool = &rawTool{fields: map[string]any{}, params: map[string]string{}}
				rawTools = append(rawTools, curTool)
			}
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			curTool = nil
			continue
		}

		eqIdx := strings.Index(line, "=")
		if eqIdx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eqIdx])
		valPart := strings.TrimSpace(line[eqIdx+1:])

		// Handle multi-line triple-quoted strings ("""...""" or '''...''')
		if strings.HasPrefix(valPart, `"""`) || strings.HasPrefix(valPart, `'''`) {
			delim := valPart[:3]
			rest := valPart[3:]
			var sb strings.Builder
			if endIdx := strings.Index(rest, delim); endIdx >= 0 {
				sb.WriteString(rest[:endIdx])
			} else {
				if rest != "" {
					sb.WriteString(rest)
					sb.WriteString("\n")
				}
				for i+1 < len(lines) {
					i++
					next := lines[i]
					if endIdx := strings.Index(next, delim); endIdx >= 0 {
						sb.WriteString(next[:endIdx])
						break
					}
					sb.WriteString(next)
					sb.WriteString("\n")
				}
			}
			assignField(p, curTool, section, key, strings.TrimSpace(sb.String()))
			continue
		}

		valPart = stripInlineComment(valPart)
		val := parseTomlValue(valPart)
		assignField(p, curTool, section, key, val)
	}

	if p.ID == "" {
		return nil, fmt.Errorf("missing [procedure].id")
	}
	if len(p.AllowedTemplates) == 0 {
		return nil, fmt.Errorf("missing [contract].allowed_templates")
	}

	for _, rt := range rawTools {
		t := ToolSpec{
			Name:        asString(rt.fields["name"]),
			Description: asString(rt.fields["description"]),
			Transport:   asString(rt.fields["transport"]),
			Endpoint:    asString(rt.fields["endpoint"]),
			Method:      asString(rt.fields["method"]),
			MCPTool:     asString(rt.fields["mcp_tool"]),
			Effect:      asString(rt.fields["effect"]),
		}
		if t.Transport == "" {
			t.Transport = "http"
		}
		if t.Method == "" {
			t.Method = "POST"
		}
		if t.Effect == "" {
			t.Effect = "read"
		}
		props := map[string]any{}
		for pk, pspec := range rt.params {
			propType := "string"
			desc := pspec
			if paren := strings.Index(pspec, "("); paren > 0 && strings.HasSuffix(pspec, ")") {
				propType = strings.TrimSpace(pspec[:paren])
				desc = strings.TrimSpace(pspec[paren+1 : len(pspec)-1])
			}
			if propType != "string" && propType != "number" && propType != "integer" && propType != "boolean" {
				propType = "string"
			}
			props[pk] = map[string]any{"type": propType, "description": desc}
		}
		req := rt.required
		if len(req) == 0 && len(rt.params) > 0 {
			for pk := range rt.params {
				req = append(req, pk)
			}
		}
		reqAny := make([]any, len(req))
		for i, r := range req {
			reqAny[i] = r
		}
		t.Parameters = map[string]any{
			"type":       "object",
			"properties": props,
			"required":   reqAny,
		}
		p.Tools = append(p.Tools, t)
	}

	return p, nil
}

func assignField(p *Procedure, curTool *rawTool, section, key string, val any) {
	switch section {
	case "procedure":
		switch key {
		case "id":
			p.ID = asString(val)
		case "version":
			p.Version = asString(val)
		case "mode":
			p.Mode = asString(val)
		}
	case "model":
		switch key {
		case "profile":
			p.ModelProfile = asString(val)
		case "name", "model":
			if s := asString(val); s != "" {
				p.Model = s
			}
		case "temperature":
			if f, ok := toFloat64(val); ok {
				p.Temperature = f
			}
		case "max_tokens":
			if f, ok := toFloat64(val); ok {
				p.MaxTokens = int(f)
			}
		case "timeout_ms":
			if f, ok := toFloat64(val); ok {
				p.TimeoutMs = int(f)
			}
		case "max_tool_hops":
			if f, ok := toFloat64(val); ok {
				p.MaxToolHops = int(f)
			}
		}
	case "system":
		if key == "instruction" {
			p.Instruction = asString(val)
		}
	case "contract":
		switch key {
		case "allowed_templates":
			p.AllowedTemplates = asStringSlice(val)
		case "slots":
			if m, ok := val.(map[string]string); ok {
				p.Slots = m
			}
		}
	case "dlp":
		switch key {
		case "enabled":
			if b, ok := val.(bool); ok {
				p.DLP.Enabled = b
			}
		case "rules":
			p.DLP.Rules = asStringSlice(val)
		}
	case "tools":
		if curTool != nil {
			switch key {
			case "params":
				if m, ok := val.(map[string]string); ok {
					curTool.params = m
				}
			case "required":
				curTool.required = asStringSlice(val)
			default:
				curTool.fields[key] = val
			}
		}
	}
}

func stripInlineComment(s string) string {
	inStr := false
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inStr {
			if c == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if c == quote {
				inStr = false
			}
			continue
		}
		if c == '"' || c == '\'' {
			inStr = true
			quote = c
			continue
		}
		if c == '#' {
			return strings.TrimSpace(s[:i])
		}
	}
	return strings.TrimSpace(s)
}

func parseTomlValue(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if s == "true" {
		return true
	}
	if s == "false" {
		return false
	}
	if (strings.HasPrefix(s, `"`) && strings.HasSuffix(s, `"`)) || (strings.HasPrefix(s, `'`) && strings.HasSuffix(s, `'`)) {
		if unq, err := strconv.Unquote(s); err == nil {
			return unq
		}
		return s[1 : len(s)-1]
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		if inner == "" {
			return []string{}
		}
		parts := splitTopLevel(inner, ',')
		out := make([]string, 0, len(parts))
		for _, pt := range parts {
			out = append(out, asString(parseTomlValue(pt)))
		}
		return out
	}
	if strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}") {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		out := map[string]string{}
		if inner == "" {
			return out
		}
		parts := splitTopLevel(inner, ',')
		for _, pt := range parts {
			eq := strings.Index(pt, "=")
			if eq <= 0 {
				continue
			}
			k := strings.TrimSpace(pt[:eq])
			v := asString(parseTomlValue(pt[eq+1:]))
			out[k] = v
		}
		return out
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f
	}
	return s
}

func splitTopLevel(s string, sep byte) []string {
	var parts []string
	inStr := false
	var quote byte
	depth := 0
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inStr {
			if c == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if c == quote {
				inStr = false
			}
			continue
		}
		switch c {
		case '"', '\'':
			inStr = true
			quote = c
		case '[', '{':
			depth++
		case ']', '}':
			depth--
		default:
			if c == sep && depth == 0 {
				parts = append(parts, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func asStringSlice(v any) []string {
	if sl, ok := v.([]string); ok {
		return sl
	}
	return nil
}

// LoadProceduresFromDir loads all *.cproc files from a directory.
func LoadProceduresFromDir(dir string, defaultModel string) (map[string]*Procedure, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := map[string]*Procedure{}
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".cproc") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, ent.Name()))
		if err != nil {
			continue
		}
		proc, err := ParseCproc(string(raw), defaultModel)
		if err != nil {
			continue
		}
		out[proc.ID] = proc
	}
	return out, nil
}
