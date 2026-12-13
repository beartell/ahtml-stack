// src/slot-parser.mjs — Sıfır Bağımlılıklı, Chunk-Safe Incremental JSON Slot Parser
export class IncrementalSlotParser {
  constructor({ allowedTemplates, allowedSlots, onSlotDelta }) {
    this.allowedTemplates = new Set(allowedTemplates);
    this.allowedSlots = new Set(allowedSlots);
    this.onSlotDelta = onSlotDelta;

    this.frames = [];
    this.inString = false;
    this.escape = false;
    this.unicodeBuf = null;
    this.strMode = null; // 'key' | 'root-value' | 'slot-value' | 'ignore'
    this.strBuf = '';

    this.template = null;
    this.confidence = 'medium';
    this.pendingDeltas = [];
  }

  emitDelta(slot, chunk) {
    if (!chunk) return;
    if (!this.template) {
      this.pendingDeltas.push({ slot, chunk });
    } else {
      this.onSlotDelta({ template: this.template, slot, chunk });
    }
  }

  flushPending() {
    if (!this.template || !this.pendingDeltas.length) return;
    for (const item of this.pendingDeltas) {
      this.onSlotDelta({ template: this.template, slot: item.slot, chunk: item.chunk });
    }
    this.pendingDeltas = [];
  }

  feed(chunk) {
    let slotOut = '';
    let activeSlot = null;

    const flushSlotOut = () => {
      if (slotOut && activeSlot) {
        this.emitDelta(activeSlot, slotOut);
        slotOut = '';
      }
    };

    const pushDecodedChar = ch => {
      if (this.strMode === 'slot-value') {
        const top = this.frames[this.frames.length - 1];
        if (top && this.allowedSlots.has(top.currentKey)) {
          activeSlot = top.currentKey;
          slotOut += ch;
        }
      } else if (this.strMode === 'key' || this.strMode === 'root-value') {
        this.strBuf += ch;
      }
    };

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (this.inString) {
        if (this.unicodeBuf !== null) {
          this.unicodeBuf += ch;
          if (this.unicodeBuf.length === 4) {
            const code = parseInt(this.unicodeBuf, 16);
            this.unicodeBuf = null;
            if (!Number.isNaN(code)) pushDecodedChar(String.fromCharCode(code));
          }
          continue;
        }

        if (this.escape) {
          this.escape = false;
          if (ch === 'u') {
            this.unicodeBuf = '';
          } else {
            const map = {
              n: '\n',
              r: '\r',
              t: '\t',
              b: '\b',
              f: '\f',
              '"': '"',
              '\\': '\\',
              '/': '/'
            };
            pushDecodedChar(map[ch] ?? ch);
          }
          continue;
        }

        if (ch === '\\') {
          this.escape = true;
          continue;
        }

        if (ch === '"') {
          flushSlotOut();
          const top = this.frames[this.frames.length - 1];
          if (this.strMode === 'key' && top) {
            top.currentKey = this.strBuf;
            top.phase = 'colon';
          } else if (this.strMode === 'root-value' && top) {
            if (top.currentKey === 'template') {
              if (!this.allowedTemplates.has(this.strBuf)) {
                throw new Error(`İzinsiz şablon: ${this.strBuf}`);
              }
              this.template = this.strBuf;
              this.flushPending();
            } else if (top.currentKey === 'confidence') {
              this.confidence = this.strBuf;
            }
            top.phase = 'comma';
          } else if (top) {
            top.phase = 'comma';
          }

          this.inString = false;
          this.strMode = null;
          this.strBuf = '';
          activeSlot = null;
          continue;
        }

        pushDecodedChar(ch);
        continue;
      }

      if (ch === '{') {
        this.frames.push({ type: 'object', phase: 'key', currentKey: '' });
      } else if (ch === '[') {
        this.frames.push({ type: 'array', phase: 'value', currentKey: '' });
      } else if (ch === '}' || ch === ']') {
        this.frames.pop();
        const parent = this.frames[this.frames.length - 1];
        if (parent) parent.phase = 'comma';
      } else if (ch === ':') {
        const top = this.frames[this.frames.length - 1];
        if (top) top.phase = 'value';
      } else if (ch === ',') {
        const top = this.frames[this.frames.length - 1];
        if (top) {
          top.phase = top.type === 'object' ? 'key' : 'value';
          top.currentKey = '';
        }
      } else if (ch === '"') {
        this.inString = true;
        this.strBuf = '';
        const top = this.frames[this.frames.length - 1];
        if (this.frames.length === 1 && top?.type === 'object') {
          this.strMode = top.phase === 'key' ? 'key' : 'root-value';
        } else if (
          this.frames.length === 2 &&
          this.frames[0].currentKey === 'slots' &&
          top?.type === 'object'
        ) {
          this.strMode = top.phase === 'key' ? 'key' : 'slot-value';
        } else {
          this.strMode = 'ignore';
        }
      }
    }

    flushSlotOut();
  }
}
