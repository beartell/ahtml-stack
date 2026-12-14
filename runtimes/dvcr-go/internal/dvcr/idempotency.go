package dvcr

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type idempotencyRecord struct {
	Key       string          `json:"key"`
	ToolName  string          `json:"tool_name"`
	Response  json.RawMessage `json:"response"`
	CreatedAt int64           `json:"created_at"`
}

// IdempotencyStore persists write-tool deduplication keys with 24h TTL (zero external deps).
type IdempotencyStore struct {
	mu       sync.RWMutex
	filePath string
	ttlMs    int64
	entries  map[string]idempotencyRecord
}

func NewIdempotencyStore(filePath string, ttlMs int64) *IdempotencyStore {
	if ttlMs <= 0 {
		ttlMs = 24 * 60 * 60 * 1000
	}
	s := &IdempotencyStore{
		filePath: filePath,
		ttlMs:    ttlMs,
		entries:  map[string]idempotencyRecord{},
	}
	s.loadFromDisk()
	s.PruneExpired(time.Now().UnixMilli())
	return s
}

func (s *IdempotencyStore) loadFromDisk() {
	if s.filePath == "" {
		return
	}
	f, err := os.Open(s.filePath)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		var rec idempotencyRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err == nil && rec.Key != "" {
			s.entries[rec.Key] = rec
		}
	}
}

func (s *IdempotencyStore) PruneExpired(nowMs int64) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for k, rec := range s.entries {
		if nowMs-rec.CreatedAt > s.ttlMs {
			delete(s.entries, k)
			removed++
		}
	}
	return removed
}

func (s *IdempotencyStore) Get(key string, nowMs int64) (map[string]any, bool) {
	if key == "" {
		return nil, false
	}
	s.mu.RLock()
	rec, ok := s.entries[key]
	s.mu.RUnlock()
	if !ok {
		return nil, false
	}
	if nowMs-rec.CreatedAt > s.ttlMs {
		s.mu.Lock()
		delete(s.entries, key)
		s.mu.Unlock()
		return nil, false
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Response, &out); err != nil {
		return nil, false
	}
	return out, true
}

func (s *IdempotencyStore) Set(key, toolName string, response map[string]any, nowMs int64) {
	if key == "" {
		return
	}
	raw, err := json.Marshal(response)
	if err != nil {
		return
	}
	rec := idempotencyRecord{
		Key:       key,
		ToolName:  toolName,
		Response:  raw,
		CreatedAt: nowMs,
	}
	s.mu.Lock()
	s.entries[key] = rec
	s.mu.Unlock()

	if s.filePath != "" {
		_ = os.MkdirAll(filepath.Dir(s.filePath), 0o755)
		if f, err := os.OpenFile(s.filePath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			line, _ := json.Marshal(rec)
			_, _ = f.Write(append(line, '\n'))
			_ = f.Close()
		}
	}
}

func (s *IdempotencyStore) Count() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.entries)
}
