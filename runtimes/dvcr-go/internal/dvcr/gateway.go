package dvcr

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Config holds runtime configuration for the zero-dependency Go DVCR Gateway.
type Config struct {
	Port               int
	CprocsDir          string
	PublicDir          string
	DocsDir            string
	LLMBaseURL         string
	LLMModel           string
	LLMAPIKey          string
	DeferSchemaOnTools bool
	ToolAllowedOrigins []string
	ApprovalSecret     string
	ApprovalTimeoutMs  int64
	AuthMode           string // "header" | "oidc"
	OIDCJWKSPath       string
	OIDCJWKSURL        string
	OIDCIssuer         string
	OIDCAudience       string
	AuditLogPath       string
	IdempotencyFile    string
	UpstreamURL        string // Optional sidecar reverse-proxy target for existing Java/.NET/PHP apps
}

type pendingApproval struct {
	callID    string
	tool      string
	argsHash  string
	actor     string
	expiresAt int64
	ch        chan approvalDecision
}

type approvalDecision struct {
	decision   string
	approvedBy string
	verified   bool
}

type sessionTurn struct {
	User      string
	Assistant string
}

// Gateway is the zero-dependency RFC-0001 v0.4 D-V-C-R HTTP/SSE Gateway.
type Gateway struct {
	cfg          Config
	boundOrigin  string
	procs        map[string]*Procedure
	oidc         *OIDCVerifier
	idemStore    *IdempotencyStore
	reverseProxy *httputil.ReverseProxy

	pendMu  sync.Mutex
	pending map[string]*pendingApproval

	sessMu   sync.RWMutex
	sessions map[string][]sessionTurn

	auditMu sync.Mutex
	audits  []map[string]any
}

func NewGateway(cfg Config) (*Gateway, error) {
	if cfg.Port <= 0 {
		cfg.Port = 3000
	}
	if cfg.ApprovalSecret == "" {
		cfg.ApprovalSecret = ResolveApprovalSecret()
	}
	if cfg.ApprovalTimeoutMs <= 0 {
		cfg.ApprovalTimeoutMs = 60000
	}
	if cfg.AuthMode == "" {
		cfg.AuthMode = "header"
	}

	procs, err := LoadProceduresFromDir(cfg.CprocsDir, cfg.LLMModel)
	if err != nil {
		return nil, fmt.Errorf("failed to load cprocs from %s: %w", cfg.CprocsDir, err)
	}

	var oidc *OIDCVerifier
	if strings.EqualFold(cfg.AuthMode, "oidc") {
		oidc = NewOIDCVerifier(cfg.OIDCJWKSPath, cfg.OIDCJWKSURL, cfg.OIDCIssuer, cfg.OIDCAudience)
	}

	var rp *httputil.ReverseProxy
	if strings.TrimSpace(cfg.UpstreamURL) != "" {
		if u, err := url.Parse(strings.TrimSpace(cfg.UpstreamURL)); err == nil {
			rp = httputil.NewSingleHostReverseProxy(u)
		}
	}

	return &Gateway{
		cfg:          cfg,
		boundOrigin:  fmt.Sprintf("http://127.0.0.1:%d", cfg.Port),
		procs:        procs,
		oidc:         oidc,
		idemStore:    NewIdempotencyStore(cfg.IdempotencyFile, 24*60*60*1000),
		reverseProxy: rp,
		pending:      map[string]*pendingApproval{},
		sessions:     map[string][]sessionTurn{},
	}, nil
}

func (g *Gateway) recordAudit(entry map[string]any) {
	entry["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
	g.auditMu.Lock()
	g.audits = append(g.audits, entry)
	if len(g.audits) > 500 {
		g.audits = g.audits[len(g.audits)-500:]
	}
	g.auditMu.Unlock()

	if g.cfg.AuditLogPath != "" {
		_ = os.MkdirAll(filepath.Dir(g.cfg.AuditLogPath), 0o755)
		if f, err := os.OpenFile(g.cfg.AuditLogPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			line, _ := json.Marshal(entry)
			_, _ = f.Write(append(line, '\n'))
			_ = f.Close()
		}
	}
}

func extractHeaderActor(r *http.Request) string {
	for _, h := range []string{"X-Forwarded-User", "X-Auth-Request-User", "X-Remote-User", "X-User-Id"} {
		if v := sanitizeActor(r.Header.Get(h)); v != "" {
			return v
		}
	}
	return "anonymous"
}

func (g *Gateway) authenticate(r *http.Request) (bool, string, string) {
	if strings.EqualFold(g.cfg.AuthMode, "oidc") {
		return g.oidc.AuthenticateRequest(r)
	}
	return true, extractHeaderActor(r), ""
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func sendSSE(w http.ResponseWriter, flusher http.Flusher, event string, data any) {
	b, _ := json.Marshal(data)
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, string(b))
	if flusher != nil {
		flusher.Flush()
	}
}

// ServeHTTP dispatches all RFC-0001 v0.4 routes.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path

	if r.Method == http.MethodGet && p == "/health" {
		names := make([]string, 0, len(g.procs))
		for k := range g.procs {
			names = append(names, k)
		}
		sort.Strings(names)
		g.auditMu.Lock()
		auditCnt := len(g.audits)
		g.auditMu.Unlock()
		g.sessMu.RLock()
		sessCnt := len(g.sessions)
		g.sessMu.RUnlock()

		writeJSON(w, 200, map[string]any{
			"status":           "ok",
			"runtime":          "dvcr-go",
			"rfc":              "0001-v0.4",
			"auth_mode":        g.cfg.AuthMode,
			"procedures":       names,
			"active_sessions":  sessCnt,
			"audit_entries":    auditCnt,
			"idempotency_keys": g.idemStore.Count(),
			"llm_base_url":     g.cfg.LLMBaseURL,
		})
		return
	}

	if r.Method == http.MethodGet && p == "/audit" {
		ok, _, reason := g.authenticate(r)
		if !ok {
			w.Header().Set("WWW-Authenticate", `Bearer realm="dvcr-gateway"`)
			writeJSON(w, 401, map[string]any{"ok": false, "error": reason})
			return
		}
		g.auditMu.Lock()
		entries := append([]map[string]any{}, g.audits...)
		g.auditMu.Unlock()
		writeJSON(w, 200, map[string]any{"count": len(entries), "entries": entries})
		return
	}

	if r.Method == http.MethodGet && (p == "/spec" || p == "/spec/") {
		raw, err := os.ReadFile(filepath.Join(g.cfg.PublicDir, "spec.html"))
		if err != nil {
			http.Error(w, "Spec not found", 404)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(200)
		_, _ = w.Write(raw)
		return
	}

	if r.Method == http.MethodGet && p == "/RFC-0001.txt" {
		raw, err := os.ReadFile(filepath.Join(g.cfg.DocsDir, "RFC-0001.txt"))
		if err != nil {
			http.Error(w, "RFC-0001.txt not found", 404)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(200)
		_, _ = w.Write(raw)
		return
	}

	if r.Method == http.MethodDelete && strings.HasPrefix(p, "/cproc/sessions/") {
		ok, _, reason := g.authenticate(r)
		if !ok {
			w.Header().Set("WWW-Authenticate", `Bearer realm="dvcr-gateway"`)
			writeJSON(w, 401, map[string]any{"ok": false, "error": reason})
			return
		}
		rest := strings.TrimPrefix(p, "/cproc/sessions/")
		parts := strings.SplitN(rest, "/", 2)
		if len(parts) == 2 {
			key := parts[0] + "::" + parts[1]
			g.sessMu.Lock()
			_, existed := g.sessions[key]
			delete(g.sessions, key)
			g.sessMu.Unlock()
			if existed {
				writeJSON(w, 200, map[string]any{"ok": true})
			} else {
				writeJSON(w, 404, map[string]any{"ok": false})
			}
			return
		}
	}

	if r.Method == http.MethodPost && strings.HasPrefix(p, "/cproc/tx/") && strings.HasSuffix(p, "/decision") {
		g.handleDecision(w, r)
		return
	}

	if r.Method == http.MethodPost && strings.HasPrefix(p, "/cproc/") {
		procID := strings.TrimPrefix(p, "/cproc/")
		g.handleProcedure(w, r, procID)
		return
	}

	// Serve /ahtml.js and static public assets, or forward to sidecar upstream if configured
	if r.Method == http.MethodGet && g.cfg.PublicDir != "" {
		rel := strings.TrimPrefix(p, "/")
		if rel == "" {
			rel = "index.html"
		}
		absPub, _ := filepath.Abs(g.cfg.PublicDir)
		candidate := filepath.Clean(filepath.Join(absPub, filepath.FromSlash(rel)))
		if strings.HasPrefix(candidate, absPub+string(filepath.Separator)) {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				http.ServeFile(w, r, candidate)
				return
			}
		}
	}

	if g.reverseProxy != nil {
		g.reverseProxy.ServeHTTP(w, r)
		return
	}

	http.NotFound(w, r)
}

func (g *Gateway) handleDecision(w http.ResponseWriter, r *http.Request) {
	reqOrigin := strings.TrimSpace(r.Header.Get("Origin"))
	if reqOrigin != "" {
		expected := g.boundOrigin
		if r.Host != "" {
			expected = "http://" + r.Host
		}
		if reqOrigin != expected && reqOrigin != g.boundOrigin {
			writeJSON(w, 403, map[string]any{"ok": false, "error": "cross_origin_decision_forbidden"})
			return
		}
	}

	ok, approver, reason := g.authenticate(r)
	if !ok {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dvcr-gateway"`)
		writeJSON(w, 401, map[string]any{"ok": false, "error": reason})
		return
	}

	txID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/cproc/tx/"), "/decision")
	var body struct {
		CallID        string `json:"call_id"`
		Decision      string `json:"decision"`
		ApprovalToken string `json:"approval_token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "error": "invalid_json"})
		return
	}

	g.pendMu.Lock()
	pend, exists := g.pending[txID]
	g.pendMu.Unlock()
	if !exists || pend.callID != body.CallID {
		http.Error(w, "No active approval", 404)
		return
	}

	sigOK, sigReason := VerifyApproval(
		body.ApprovalToken,
		ApprovalContext{
			TxID:      txID,
			CallID:    body.CallID,
			Tool:      pend.tool,
			ArgsHash:  pend.argsHash,
			Actor:     approver,
			ExpiresAt: pend.expiresAt,
		},
		g.cfg.ApprovalSecret,
		time.Now().UnixMilli(),
	)
	if !sigOK {
		writeJSON(w, 403, map[string]any{"ok": false, "error": sigReason})
		return
	}

	select {
	case pend.ch <- approvalDecision{decision: body.Decision, approvedBy: approver, verified: true}:
	default:
	}
	w.WriteHeader(200)
	_, _ = w.Write([]byte("OK"))
}

type llmToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type llmMessage struct {
	Role       string        `json:"role"`
	Content    any           `json:"content,omitempty"`
	ToolCalls  []llmToolCall `json:"tool_calls,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
}

func buildResponseSchema(proc *Procedure, allowedTemplates []string) map[string]any {
	slotProps := map[string]any{}
	reqSlots := make([]string, 0, len(proc.Slots))
	for k := range proc.Slots {
		slotProps[k] = map[string]any{"type": "string"}
		reqSlots = append(reqSlots, k)
	}
	sort.Strings(reqSlots)
	return map[string]any{
		"type": "json_schema",
		"json_schema": map[string]any{
			"name":   "ahtml_contract",
			"strict": true,
			"schema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"template":   map[string]any{"type": "string", "enum": allowedTemplates},
					"confidence": map[string]any{"type": "string", "enum": []string{"high", "medium", "low"}},
					"slots": map[string]any{
						"type":                 "object",
						"properties":           slotProps,
						"required":             reqSlots,
						"additionalProperties": false,
					},
				},
				"required":             []string{"template", "confidence", "slots"},
				"additionalProperties": false,
			},
		},
	}
}

func (g *Gateway) streamLLM(
	ctx context.Context,
	proc *Procedure,
	allowedTemplates []string,
	messages []llmMessage,
	enableTools bool,
	onContentChunk func(string) error,
) (*llmMessage, error) {
	hasTools := enableTools && len(proc.Tools) > 0
	payload := map[string]any{
		"model":       proc.Model,
		"temperature": proc.Temperature,
		"max_tokens":  proc.MaxTokens,
		"stream":      true,
		"messages":    messages,
	}
	if !hasTools || !g.cfg.DeferSchemaOnTools {
		payload["response_format"] = buildResponseSchema(proc, allowedTemplates)
	}
	if hasTools {
		tools := make([]map[string]any, 0, len(proc.Tools))
		for _, t := range proc.Tools {
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  t.Parameters,
				},
			})
		}
		payload["tools"] = tools
	}

	rawBody, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		strings.TrimRight(g.cfg.LLMBaseURL, "/")+"/chat/completions",
		bytes.NewReader(rawBody),
	)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if g.cfg.LLMAPIKey != "" {
		req.Header.Set("Authorization", "Bearer "+g.cfg.LLMAPIKey)
	}

	timeout := time.Duration(proc.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("LLM HTTP %d: %s", resp.StatusCode, string(errBytes))
	}

	var contentBuf strings.Builder
	tcMap := map[int]*llmToolCall{}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		dataStr := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if dataStr == "" || dataStr == "[DONE]" {
			continue
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(dataStr), &frame); err != nil || len(frame.Choices) == 0 {
			continue
		}
		delta := frame.Choices[0].Delta
		if delta.Content != "" {
			contentBuf.WriteString(delta.Content)
			if onContentChunk != nil {
				if err := onContentChunk(delta.Content); err != nil {
					return nil, err
				}
			}
		}
		for _, tc := range delta.ToolCalls {
			cur, exists := tcMap[tc.Index]
			if !exists {
				cur = &llmToolCall{ID: fmt.Sprintf("call_%d", tc.Index), Type: "function"}
				tcMap[tc.Index] = cur
			}
			if tc.ID != "" {
				cur.ID = tc.ID
			}
			cur.Function.Name += tc.Function.Name
			cur.Function.Arguments += tc.Function.Arguments
		}
	}

	var toolCalls []llmToolCall
	if len(tcMap) > 0 {
		idxs := make([]int, 0, len(tcMap))
		for idx := range tcMap {
			idxs = append(idxs, idx)
		}
		sort.Ints(idxs)
		for _, idx := range idxs {
			toolCalls = append(toolCalls, *tcMap[idx])
		}
	}

	msg := &llmMessage{Role: "assistant", ToolCalls: toolCalls}
	if contentBuf.Len() > 0 {
		msg.Content = contentBuf.String()
	}
	return msg, nil
}

func (g *Gateway) handleProcedure(w http.ResponseWriter, r *http.Request, procID string) {
	ok, actor, reason := g.authenticate(r)
	if !ok {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dvcr-gateway"`)
		writeJSON(w, 401, map[string]any{"ok": false, "error": reason})
		return
	}

	proc, exists := g.procs[procID]
	if !exists {
		http.Error(w, "Procedure not found", 404)
		return
	}

	var reqBody struct {
		TxID      string         `json:"tx_id"`
		Memory    string         `json:"memory"`
		SessionID string         `json:"session_id"`
		Inputs    map[string]any `json:"inputs"`
		Context   map[string]any `json:"context"`
		Templates []string       `json:"templates"`
	}
	if err := json.NewDecoder(r.Body).Decode(&reqBody); err != nil {
		http.Error(w, "Invalid JSON", 400)
		return
	}

	txStart := time.Now()
	txID := reqBody.TxID
	if txID == "" {
		txID = fmt.Sprintf("tx_%d", time.Now().UnixMilli())
	}

	// Intersect client templates with procedure allowed_templates
	allowedTemplates := proc.AllowedTemplates
	if len(reqBody.Templates) > 0 {
		reqSet := map[string]bool{}
		for _, t := range reqBody.Templates {
			reqSet[t] = true
		}
		var inter []string
		for _, t := range proc.AllowedTemplates {
			if reqSet[t] {
				inter = append(inter, t)
			}
		}
		allowedTemplates = inter
	}

	// Server-side DLP redaction before LLM invocation
	dlpInput := map[string]any{
		"inputs":  reqBody.Inputs,
		"context": reqBody.Context,
	}
	redactedAny, dlpHits := RedactPayload(dlpInput, proc.DLP)
	redactedMap, _ := redactedAny.(map[string]any)
	safeInputs, _ := redactedMap["inputs"].(map[string]any)
	safeContext, _ := redactedMap["context"].(map[string]any)

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(200)
	flusher, _ := w.(http.Flusher)

	if len(allowedTemplates) == 0 {
		sendSSE(w, flusher, "rollback", map[string]any{"tx_id": txID, "reason": "no_allowed_templates"})
		return
	}

	ctx := r.Context()
	sendSSE(w, flusher, "state", map[string]any{"tx_id": txID, "state": "thinking"})

	useSession := strings.EqualFold(strings.TrimSpace(reqBody.Memory), "session") && strings.TrimSpace(reqBody.SessionID) != ""
	sessKey := procID + "::" + strings.TrimSpace(reqBody.SessionID)

	var userPromptParts []string
	if useSession {
		g.sessMu.RLock()
		hist := append([]sessionTurn{}, g.sessions[sessKey]...)
		g.sessMu.RUnlock()
		if len(hist) > 0 {
			var hb strings.Builder
			hb.WriteString("### Önceki Oturum Geçmişi\n")
			for _, h := range hist {
				hb.WriteString("- Kullanıcı: " + h.User + "\n- Asistan: " + h.Assistant + "\n")
			}
			userPromptParts = append(userPromptParts, hb.String())
		}
	}
	if len(safeContext) > 0 {
		cb, _ := json.Marshal(safeContext)
		userPromptParts = append(userPromptParts, "### Sayfa Bağlamı\n"+string(cb))
	}
	ib, _ := json.Marshal(safeInputs)
	userPromptParts = append(userPromptParts, "### Kullanıcı İsteği\n"+string(ib))

	messages := []llmMessage{
		{Role: "system", Content: proc.Instruction},
		{Role: "user", Content: strings.Join(userPromptParts, "\n\n")},
	}

	slotNames := make([]string, 0, len(proc.Slots))
	for k := range proc.Slots {
		slotNames = append(slotNames, k)
	}

	var executedWrites []map[string]any
	var toolsCalled []map[string]any
	var approvals []map[string]any
	var finalParsed map[string]any

	failTx := func(errReason string) {
		isPartial := len(executedWrites) > 0
		outcome := "rollback"
		if isPartial {
			outcome = "partial-commit"
		}
		g.recordAudit(map[string]any{
			"tx_id":          txID,
			"proc_id":        procID,
			"actor":          actor,
			"dlp_redactions": dlpHits,
			"outcome":        outcome,
			"reason":         errReason,
			"tools_called":   toolsCalled,
			"executed_calls": executedWrites,
			"approvals":      approvals,
			"duration_ms":    time.Since(txStart).Milliseconds(),
		})
		if isPartial {
			sendSSE(w, flusher, "partial-commit", map[string]any{
				"tx_id":          txID,
				"mutated":        true,
				"executed_calls": executedWrites,
				"reason":         errReason,
			})
		} else {
			sendSSE(w, flusher, "rollback", map[string]any{"tx_id": txID, "reason": errReason})
		}
	}

	for hop := 0; hop < proc.MaxToolHops; hop++ {
		parser := NewIncrementalSlotParser(allowedTemplates, slotNames, func(d SlotDelta) {
			sendSSE(w, flusher, "slot-delta", map[string]any{
				"tx_id":    txID,
				"template": d.Template,
				"slot":     d.Slot,
				"chunk":    d.Chunk,
			})
		})

		enableTools := len(proc.Tools) > 0
		var onChunk func(string) error
		if !enableTools || !g.cfg.DeferSchemaOnTools {
			onChunk = func(ch string) error { return parser.Feed(ch) }
		}

		msg, err := g.streamLLM(ctx, proc, allowedTemplates, messages, enableTools, onChunk)
		if err != nil {
			failTx(err.Error())
			return
		}

		if len(msg.ToolCalls) == 0 {
			contentStr, _ := msg.Content.(string)
			if enableTools && g.cfg.DeferSchemaOnTools {
				// Pass-2 structured schema formatting
				finalParser := NewIncrementalSlotParser(allowedTemplates, slotNames, func(d SlotDelta) {
					sendSSE(w, flusher, "slot-delta", map[string]any{
						"tx_id":    txID,
						"template": d.Template,
						"slot":     d.Slot,
						"chunk":    d.Chunk,
					})
				})
				msg2, err2 := g.streamLLM(ctx, proc, allowedTemplates, messages, false, func(ch string) error {
					return finalParser.Feed(ch)
				})
				if err2 != nil {
					failTx(err2.Error())
					return
				}
				contentStr, _ = msg2.Content.(string)
			}

			if err := json.Unmarshal([]byte(contentStr), &finalParsed); err != nil {
				failTx("invalid_final_json: " + err.Error())
				return
			}
			if okV, reasonV := VerifyContractOutput(finalParsed, allowedTemplates, proc.Slots); !okV {
				failTx(reasonV)
				return
			}
			break
		}

		messages = append(messages, *msg)

		for _, call := range msg.ToolCalls {
			var tool *ToolSpec
			for i := range proc.Tools {
				if proc.Tools[i].Name == call.Function.Name {
					tool = &proc.Tools[i]
					break
				}
			}
			if tool == nil {
				failTx("unknown_tool:" + call.Function.Name)
				return
			}

			var args map[string]any
			if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil {
				if hop >= proc.MaxToolHops-1 {
					failTx("tool_validation_failed:invalid_json")
					return
				}
				errJSON, _ := json.Marshal(map[string]any{"ok": false, "validation_errors": []string{"args: invalid JSON"}})
				messages = append(messages, llmMessage{Role: "tool", ToolCallID: call.ID, Content: string(errJSON)})
				continue
			}

			// Pre-execution JSON Schema validation + 1-hop self-repair (BEFORE <dialog> or execution)
			if valid, valErrs := ValidateToolArgs(args, tool.Parameters); !valid {
				if hop >= proc.MaxToolHops-1 {
					failTx("tool_validation_failed:" + strings.Join(valErrs, "; "))
					return
				}
				errJSON, _ := json.Marshal(map[string]any{"ok": false, "validation_errors": valErrs})
				messages = append(messages, llmMessage{Role: "tool", ToolCallID: call.ID, Content: string(errJSON)})
				continue
			}

			argsSha := HashArgs(args)
			idemKey := txID + ":" + call.ID
			approvedBy := ""

			if tool.Effect == "write" {
				expiresAt := time.Now().UnixMilli() + g.cfg.ApprovalTimeoutMs
				token := SignApproval(ApprovalContext{
					TxID:      txID,
					CallID:    call.ID,
					Tool:      tool.Name,
					ArgsHash:  argsSha,
					Actor:     actor,
					ExpiresAt: expiresAt,
				}, g.cfg.ApprovalSecret)

				// Register pending approval BEFORE emitting SSE frame (eliminates race conditions)
				pend := &pendingApproval{
					callID:    call.ID,
					tool:      tool.Name,
					argsHash:  argsSha,
					actor:     actor,
					expiresAt: expiresAt,
					ch:        make(chan approvalDecision, 1),
				}
				g.pendMu.Lock()
				g.pending[txID] = pend
				g.pendMu.Unlock()

				sendSSE(w, flusher, "approval-required", map[string]any{
					"tx_id":          txID,
					"call_id":        call.ID,
					"tool":           tool.Name,
					"args":           args,
					"args_sha256":    argsSha,
					"approval_token": token,
					"expires_at":     expiresAt,
				})

				timer := time.NewTimer(time.Duration(g.cfg.ApprovalTimeoutMs) * time.Millisecond)
				var dec approvalDecision
				select {
				case dec = <-pend.ch:
					timer.Stop()
				case <-timer.C:
					dec = approvalDecision{decision: "deny"}
				case <-ctx.Done():
					timer.Stop()
					dec = approvalDecision{decision: "deny"}
				}
				g.pendMu.Lock()
				delete(g.pending, txID)
				g.pendMu.Unlock()

				approvedBy = dec.approvedBy
				approvals = append(approvals, map[string]any{
					"tool":              tool.Name,
					"decision":          dec.decision,
					"approved_by":       dec.approvedBy,
					"args_sha256":       argsSha,
					"approval_verified": dec.verified,
				})
				if dec.decision != "approve" {
					failTx("user_denied")
					return
				}
				sendSSE(w, flusher, "state", map[string]any{"tx_id": txID, "state": "thinking"})
			}

			extraHdrs := map[string]string{}
			if actor != "" && actor != "anonymous" {
				extraHdrs["X-AHTML-Actor"] = actor
			}
			if approvedBy != "" && approvedBy != "anonymous" {
				extraHdrs["X-AHTML-Approved-By"] = approvedBy
			}

			toolRes, statusCode, err := ExecuteTool(
				ctx,
				*tool,
				args,
				g.boundOrigin,
				g.cfg.ToolAllowedOrigins,
				extraHdrs,
				idemKey,
				g.idemStore,
				proc.TimeoutMs,
			)
			if err != nil {
				failTx(err.Error())
				return
			}

			callRec := map[string]any{
				"tool":      tool.Name,
				"call_id":   call.ID,
				"transport": tool.Transport,
				"effect":    tool.Effect,
				"status":    statusCode,
			}
			if tool.Effect == "write" {
				callRec["idempotency_key"] = idemKey
				callRec["args_sha256"] = argsSha
				executedWrites = append(executedWrites, callRec)
			}
			toolsCalled = append(toolsCalled, callRec)

			resBytes, _ := json.Marshal(toolRes)
			messages = append(messages, llmMessage{
				Role:       "tool",
				ToolCallID: call.ID,
				Content:    string(resBytes),
			})
		}
	}

	if finalParsed == nil {
		failTx("max_tool_hops_exceeded")
		return
	}

	// D-V-C-R Commit-Only Memory Barrier
	if useSession {
		var uParts []string
		for _, v := range safeInputs {
			uParts = append(uParts, fmt.Sprint(v))
		}
		slotsMap, _ := finalParsed["slots"].(map[string]any)
		var aParts []string
		for _, v := range slotsMap {
			aParts = append(aParts, fmt.Sprint(v))
		}
		g.sessMu.Lock()
		hist := append(g.sessions[sessKey], sessionTurn{
			User:      strings.Join(uParts, " "),
			Assistant: strings.Join(aParts, " "),
		})
		if len(hist) > 6 {
			hist = hist[len(hist)-6:]
		}
		g.sessions[sessKey] = hist
		g.sessMu.Unlock()
	}

	conf, _ := finalParsed["confidence"].(string)
	if conf == "" {
		conf = "medium"
	}
	g.recordAudit(map[string]any{
		"tx_id":          txID,
		"proc_id":        procID,
		"actor":          actor,
		"dlp_redactions": dlpHits,
		"outcome":        "commit",
		"template":       finalParsed["template"],
		"confidence":     conf,
		"tools_called":   toolsCalled,
		"approvals":      approvals,
		"duration_ms":    time.Since(txStart).Milliseconds(),
	})

	sendSSE(w, flusher, "commit", map[string]any{
		"tx_id":      txID,
		"confidence": conf,
		"mutated":    len(executedWrites) > 0,
	})
}
