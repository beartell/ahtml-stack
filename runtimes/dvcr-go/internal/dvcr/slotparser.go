package dvcr

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
)

// SlotDelta represents an incremental text fragment emitted for an authorized template slot.
type SlotDelta struct {
	Template string `json:"template"`
	Slot     string `json:"slot"`
	Chunk    string `json:"chunk"`
}

// IncrementalSlotParser streams LLM JSON output into template-locked slot deltas.
type IncrementalSlotParser struct {
	allowedTemplates map[string]bool
	allowedSlots     map[string]bool
	onSlotDelta      func(SlotDelta)

	template         string
	pendingDeltas    []SlotDelta
	depth            int
	inString         bool
	escape           bool
	unicodeMode      bool
	unicodeBuf       string
	pendingHighSurr  rune
	currentStr       strings.Builder
	expectKey        bool
	expectColon      bool
	expectValue      bool
	topKey           string
	inSlotsObj       bool
	slotsDepth       int
	currentSlotKey   string
	capturingSlotVal bool
	capturingTplVal  bool
	expectSlotColon  bool
	expectSlotVal    bool
}

// NewIncrementalSlotParser creates a chunk-safe incremental JSON slot parser.
func NewIncrementalSlotParser(allowedTemplates, allowedSlots []string, onSlotDelta func(SlotDelta)) *IncrementalSlotParser {
	tplMap := make(map[string]bool, len(allowedTemplates))
	for _, t := range allowedTemplates {
		tplMap[t] = true
	}
	slotMap := make(map[string]bool, len(allowedSlots))
	for _, s := range allowedSlots {
		slotMap[s] = true
	}
	return &IncrementalSlotParser{
		allowedTemplates: tplMap,
		allowedSlots:     slotMap,
		onSlotDelta:      onSlotDelta,
	}
}

func (p *IncrementalSlotParser) emitDelta(slot, chunk string) {
	if chunk == "" {
		return
	}
	if p.template == "" {
		p.pendingDeltas = append(p.pendingDeltas, SlotDelta{Slot: slot, Chunk: chunk})
		return
	}
	if p.onSlotDelta != nil {
		p.onSlotDelta(SlotDelta{Template: p.template, Slot: slot, Chunk: chunk})
	}
}

func (p *IncrementalSlotParser) flushPending() {
	if p.template == "" || len(p.pendingDeltas) == 0 {
		return
	}
	for _, d := range p.pendingDeltas {
		if p.onSlotDelta != nil {
			p.onSlotDelta(SlotDelta{Template: p.template, Slot: d.Slot, Chunk: d.Chunk})
		}
	}
	p.pendingDeltas = nil
}

// Feed consumes an arbitrary UTF-8 chunk of streaming JSON tokens.
func (p *IncrementalSlotParser) Feed(chunk string) error {
	for _, r := range chunk {
		if p.inString {
			if p.unicodeMode {
				p.unicodeBuf += string(r)
				if len(p.unicodeBuf) == 4 {
					code, err := strconv.ParseUint(p.unicodeBuf, 16, 16)
					if err != nil {
						return fmt.Errorf("invalid unicode escape \\u%s", p.unicodeBuf)
					}
					p.unicodeMode = false
					p.unicodeBuf = ""
					ru := rune(code)
					if p.pendingHighSurr != 0 {
						combined := utf16.DecodeRune(p.pendingHighSurr, ru)
						p.pendingHighSurr = 0
						p.appendDecoded(string(combined))
					} else if utf16.IsSurrogate(ru) {
						p.pendingHighSurr = ru
					} else {
						p.appendDecoded(string(ru))
					}
				}
				continue
			}

			if p.escape {
				p.escape = false
				switch r {
				case '"', '\\', '/':
					p.appendDecoded(string(r))
				case 'b':
					p.appendDecoded("\b")
				case 'f':
					p.appendDecoded("\f")
				case 'n':
					p.appendDecoded("\n")
				case 'r':
					p.appendDecoded("\r")
				case 't':
					p.appendDecoded("\t")
				case 'u':
					p.unicodeMode = true
					p.unicodeBuf = ""
				default:
					p.appendDecoded(string(r))
				}
				continue
			}

			if r == '\\' {
				p.escape = true
				continue
			}
			if r == '"' {
				p.inString = false
				if err := p.onStringEnd(); err != nil {
					return err
				}
				continue
			}
			p.appendDecoded(string(r))
			continue
		}

		// Outside string
		switch r {
		case ' ', '\t', '\r', '\n':
			continue
		case '{':
			p.depth++
			if p.depth == 1 {
				p.expectKey = true
			} else if p.depth == 2 && p.expectValue && p.topKey == "slots" {
				p.inSlotsObj = true
				p.slotsDepth = p.depth
				p.expectValue = false
				p.expectKey = true
			}
		case '}':
			if p.inSlotsObj && p.depth == p.slotsDepth {
				p.inSlotsObj = false
				p.currentSlotKey = ""
				p.expectSlotColon = false
				p.expectSlotVal = false
			}
			p.depth--
			if p.depth == 1 {
				p.expectKey = false
				p.expectValue = false
				p.topKey = ""
			}
		case ':':
			if p.inSlotsObj && p.depth == p.slotsDepth && p.expectSlotColon {
				p.expectSlotColon = false
				p.expectSlotVal = true
			} else if p.depth == 1 && p.expectColon {
				p.expectColon = false
				p.expectValue = true
			}
		case ',':
			if p.inSlotsObj && p.depth == p.slotsDepth {
				p.currentSlotKey = ""
				p.expectSlotVal = false
				p.expectKey = true
			} else if p.depth == 1 {
				p.topKey = ""
				p.expectValue = false
				p.expectKey = true
			}
		case '"':
			p.inString = true
			p.currentStr.Reset()
			p.capturingTplVal = false
			p.capturingSlotVal = false
			if p.inSlotsObj && p.depth == p.slotsDepth && p.expectSlotVal {
				p.expectSlotVal = false
				if len(p.allowedSlots) == 0 || p.allowedSlots[p.currentSlotKey] {
					p.capturingSlotVal = true
				}
			} else if p.depth == 1 && p.expectValue {
				p.expectValue = false
				if p.topKey == "template" {
					p.capturingTplVal = true
				}
			}
		}
	}
	return nil
}

func (p *IncrementalSlotParser) appendDecoded(s string) {
	if p.capturingSlotVal {
		p.emitDelta(p.currentSlotKey, s)
		return
	}
	p.currentStr.WriteString(s)
}

func (p *IncrementalSlotParser) onStringEnd() error {
	if p.capturingSlotVal {
		p.capturingSlotVal = false
		return nil
	}
	val := p.currentStr.String()
	p.currentStr.Reset()

	if p.capturingTplVal {
		p.capturingTplVal = false
		if len(p.allowedTemplates) > 0 && !p.allowedTemplates[val] {
			return fmt.Errorf("unauthorized template: %s", val)
		}
		p.template = val
		p.flushPending()
		return nil
	}

	if p.inSlotsObj && p.depth == p.slotsDepth && p.expectKey {
		p.expectKey = false
		p.currentSlotKey = val
		p.expectSlotColon = true
		return nil
	}

	if p.depth == 1 && p.expectKey {
		p.expectKey = false
		p.topKey = val
		p.expectColon = true
		return nil
	}

	return nil
}
