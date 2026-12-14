// dvcr-go — Zero-Dependency Single-Binary RFC-0001 v0.4 DVCR Gateway
package main

import (
	"bufio"
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/beartell/ahtml-stack/runtimes/dvcr-go/internal/dvcr"
)

func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.Index(line, "=")
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.Trim(strings.TrimSpace(line[eq+1:]), `"'`)
		if _, exists := os.LookupEnv(k); !exists {
			_ = os.Setenv(k, v)
		}
	}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	loadDotEnv(".env")

	port, _ := strconv.Atoi(envOr("PORT", "3000"))
	if port <= 0 {
		port = 3000
	}

	var allowedOrigins []string
	for _, s := range strings.Split(os.Getenv("TOOL_ALLOWED_ORIGINS"), ",") {
		if t := strings.TrimSpace(s); t != "" {
			allowedOrigins = append(allowedOrigins, t)
		}
	}

	cfg := dvcr.Config{
		Port:               port,
		CprocsDir:          envOr("CPROCS_DIR", "cprocs"),
		PublicDir:          envOr("PUBLIC_DIR", "public"),
		DocsDir:            envOr("DOCS_DIR", "docs"),
		LLMBaseURL:         envOr("LLM_BASE_URL", "http://127.0.0.1:8080/v1"),
		LLMModel:           envOr("LLM_MODEL", "local-model"),
		LLMAPIKey:          envOr("LLM_API_KEY", "local-no-key"),
		DeferSchemaOnTools: envOr("LLM_DEFER_SCHEMA_ON_TOOLS", "1") == "1",
		ToolAllowedOrigins: allowedOrigins,
		ApprovalSecret:     dvcr.ResolveApprovalSecret(),
		AuthMode:           envOr("AUTH_MODE", "header"),
		OIDCJWKSPath:       os.Getenv("OIDC_JWKS_PATH"),
		OIDCJWKSURL:        os.Getenv("OIDC_JWKS_URL"),
		OIDCIssuer:         os.Getenv("OIDC_ISSUER"),
		OIDCAudience:       os.Getenv("OIDC_AUDIENCE"),
		AuditLogPath:       os.Getenv("AUDIT_LOG_PATH"),
		IdempotencyFile:    os.Getenv("IDEMPOTENCY_FILE"),
		UpstreamURL:        os.Getenv("UPSTREAM_URL"),
	}

	gw, err := dvcr.NewGateway(cfg)
	if err != nil {
		log.Fatalf("dvcr-go startup error: %v", err)
	}

	srv := &http.Server{
		Addr:    fmt.Sprintf("127.0.0.1:%d", port),
		Handler: gw,
	}

	go func() {
		log.Printf("dvcr-go (RFC-0001 v0.4) listening -> http://127.0.0.1:%d (auth=%s)", port, cfg.AuthMode)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}
