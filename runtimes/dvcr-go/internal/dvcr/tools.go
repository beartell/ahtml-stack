package dvcr

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func resolveAndGuardURL(endpoint, baseOrigin string, allowedOrigins []string, toolName string) (*url.URL, error) {
	var target *url.URL
	var err error
	if strings.HasPrefix(endpoint, "/") {
		base, berr := url.Parse(baseOrigin)
		if berr != nil {
			return nil, berr
		}
		target, err = base.Parse(endpoint)
	} else {
		target, err = url.Parse(endpoint)
	}
	if err != nil {
		return nil, err
	}
	if target.Scheme != "http" && target.Scheme != "https" {
		return nil, fmt.Errorf("SSRF blocked (%s): unsupported scheme %s", toolName, target.Scheme)
	}

	targetOrigin := target.Scheme + "://" + target.Host
	allowSet := map[string]bool{}
	if base, err := url.Parse(baseOrigin); err == nil && base.Host != "" {
		allowSet[base.Scheme+"://"+base.Host] = true
	}
	allowAll := false
	for _, raw := range allowedOrigins {
		item := strings.TrimSpace(raw)
		if item == "" {
			continue
		}
		if item == "*" {
			allowAll = true
			continue
		}
		if u, err := url.Parse(item); err == nil && u.Host != "" {
			allowSet[u.Scheme+"://"+u.Host] = true
		}
	}
	if !allowAll && !allowSet[targetOrigin] {
		return nil, fmt.Errorf("SSRF blocked (%s): origin not allowed %s", toolName, targetOrigin)
	}
	return target, nil
}

// ExecuteTool executes an HTTP REST or MCP Streamable HTTP (JSON-RPC 2.0) tool with SSRF guard and idempotency.
func ExecuteTool(
	ctx context.Context,
	tool ToolSpec,
	args map[string]any,
	baseOrigin string,
	allowedOrigins []string,
	extraHeaders map[string]string,
	idempotencyKey string,
	idemStore *IdempotencyStore,
	timeoutMs int,
) (map[string]any, int, error) {
	if args == nil {
		args = map[string]any{}
	}
	storeKey := ""
	if tool.Effect == "write" && idempotencyKey != "" && idemStore != nil {
		storeKey = fmt.Sprintf("%s::%s::%s", tool.Transport, tool.Name, idempotencyKey)
		if cached, ok := idemStore.Get(storeKey, time.Now().UnixMilli()); ok {
			return cached, 200, nil
		}
	}

	targetURL, err := resolveAndGuardURL(tool.Endpoint, baseOrigin, allowedOrigins, tool.Name)
	if err != nil {
		return nil, 0, err
	}

	if timeoutMs <= 0 {
		timeoutMs = 15000
	}
	client := &http.Client{Timeout: time.Duration(timeoutMs) * time.Millisecond}

	if tool.Transport == "mcp" {
		remoteName := tool.MCPTool
		if remoteName == "" {
			remoteName = tool.Name
		}
		rpcParams := map[string]any{
			"name":      remoteName,
			"arguments": args,
		}
		if tool.Effect == "write" && idempotencyKey != "" {
			rpcParams["_meta"] = map[string]any{"idempotencyKey": idempotencyKey}
		}
		rpcBody, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  rpcParams,
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL.String(), bytes.NewReader(rpcBody))
		if err != nil {
			return nil, 0, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-03-26")
		for k, v := range extraHeaders {
			req.Header.Set(k, v)
		}
		if tool.Effect == "write" && idempotencyKey != "" {
			req.Header.Set("X-Idempotency-Key", idempotencyKey)
		}

		resp, err := client.Do(req)
		if err != nil {
			return nil, 0, err
		}
		defer resp.Body.Close()
		rawBytes, _ := io.ReadAll(resp.Body)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, resp.StatusCode, fmt.Errorf("MCP HTTP error (%s %d): %s", tool.Name, resp.StatusCode, string(rawBytes))
		}
		var rpcResp map[string]any
		if err := json.Unmarshal(rawBytes, &rpcResp); err != nil {
			return nil, resp.StatusCode, fmt.Errorf("MCP invalid JSON: %w", err)
		}
		if rpcResp["error"] != nil {
			return nil, resp.StatusCode, fmt.Errorf("MCP JSON-RPC error: %v", rpcResp["error"])
		}
		resMap, _ := rpcResp["result"].(map[string]any)
		if isErr, _ := resMap["isError"].(bool); isErr {
			return nil, resp.StatusCode, fmt.Errorf("MCP tool execution error (%s)", tool.Name)
		}
		out := map[string]any{"ok": true}
		if sc, ok := resMap["structuredContent"].(map[string]any); ok {
			out = sc
		}
		out["_meta"] = map[string]any{"transport": "mcp", "mcp_tool": remoteName, "status": resp.StatusCode}
		if storeKey != "" {
			idemStore.Set(storeKey, tool.Name, out, time.Now().UnixMilli())
		}
		return out, resp.StatusCode, nil
	}

	// HTTP REST tool
	method := strings.ToUpper(tool.Method)
	if method == "" {
		method = http.MethodPost
	}
	var bodyReader io.Reader
	if method == http.MethodGet || method == http.MethodDelete {
		q := targetURL.Query()
		for k, v := range args {
			q.Set(k, fmt.Sprint(v))
		}
		targetURL.RawQuery = q.Encode()
	} else {
		b, _ := json.Marshal(args)
		bodyReader = bytes.NewReader(b)
	}

	req, err := http.NewRequestWithContext(ctx, method, targetURL.String(), bodyReader)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Accept", "application/json")
	if bodyReader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	if tool.Effect == "write" && idempotencyKey != "" {
		req.Header.Set("X-Idempotency-Key", idempotencyKey)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	rawBytes, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.StatusCode, fmt.Errorf("HTTP tool error (%s %d): %s", tool.Name, resp.StatusCode, string(rawBytes))
	}
	out := map[string]any{"ok": true}
	if len(bytes.TrimSpace(rawBytes)) > 0 {
		_ = json.Unmarshal(rawBytes, &out)
	}
	out["_meta"] = map[string]any{"method": method, "status": resp.StatusCode}
	if storeKey != "" {
		idemStore.Set(storeKey, tool.Name, out, time.Now().UnixMilli())
	}
	return out, resp.StatusCode, nil
}
