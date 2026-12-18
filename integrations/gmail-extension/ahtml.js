// public/ahtml.js — RFC-0001 Sıfır Bağımlılıklı A-HTML Mikro-Runtime
(() => {
  const activeControllers = new WeakMap();
  const debounceTimers = new WeakMap();
  const fallbackSessionIds = new WeakMap();

  const IGNORE_SELECTOR = 'script, style, input[type="password"], [data-agent-ignore]';

  function resolveSessionId(agentEl, src) {
    const key = `ahtml:session:${agentEl.id || src}`;
    try {
      let sid = window.sessionStorage.getItem(key);
      if (!sid) {
        sid = `sess_${crypto.randomUUID().slice(0, 12)}`;
        window.sessionStorage.setItem(key, sid);
      }
      return sid;
    } catch {
      let sid = fallbackSessionIds.get(agentEl);
      if (!sid) {
        sid = `sess_${crypto.randomUUID().slice(0, 12)}`;
        fallbackSessionIds.set(agentEl, sid);
      }
      return sid;
    }
  }

  function extractDomMemory(targetEl) {
    const clone = targetEl.cloneNode(true);
    clone.querySelectorAll(`[data-tx-draft], ${IGNORE_SELECTOR}`).forEach(n => n.remove());
    return clone.textContent.replace(/\s+/g, ' ').trim();
  }

  function extractContext(selectorList) {
    if (!selectorList) return {};
    const snapshot = {};
    for (const raw of selectorList.split(',')) {
      const sel = raw.trim();
      if (!sel) continue;
      const el = document.querySelector(sel);
      if (!el || el.matches(IGNORE_SELECTOR)) continue;

      if (el.tagName === 'TABLE') {
        snapshot[sel] = Array.from(el.rows).map(row =>
          Array.from(row.cells)
            .filter(cell => !cell.closest(IGNORE_SELECTOR))
            .map(cell => cell.textContent.trim())
        );
      } else if (el.matches('input, textarea, select')) {
        snapshot[sel] = el.value;
      } else {
        const clone = el.cloneNode(true);
        clone.querySelectorAll(IGNORE_SELECTOR).forEach(n => n.remove());
        snapshot[sel] = clone.textContent.replace(/\s+/g, ' ').trim();
      }
    }
    return snapshot;
  }

  async function refreshContextFromServer(selectorList) {
    if (!selectorList) return;
    try {
      const res = await fetch(window.location.href, {
        headers: { Accept: 'text/html' },
        cache: 'no-store'
      });
      if (!res.ok) return;
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      for (const raw of selectorList.split(',')) {
        const sel = raw.trim();
        if (!sel) continue;
        const currentEl = document.querySelector(sel);
        const freshEl = doc.querySelector(sel);
        if (!currentEl || !freshEl || currentEl.matches(IGNORE_SELECTOR)) continue;
        freshEl.querySelectorAll('script').forEach(s => s.remove());
        const imported = Array.from(freshEl.childNodes).map(n => document.importNode(n, true));
        currentEl.replaceChildren(...imported);
      }
    } catch {
      // Bağlam yenileme başarısız olursa mevcut DOM korunur
    }
  }

  function ensureDraftNode(target, txId, templateId, swap) {
    let draft = target.querySelector(`[data-tx-draft="${txId}"]`);
    if (draft) return draft;

    draft = document.createElement('div');
    draft.dataset.txDraft = txId;

    if (templateId) {
      const tpl = document.getElementById(templateId);
      if (!tpl || tpl.tagName !== 'TEMPLATE') {
        throw new Error(`İzinli şablon bulunamadı: #${templateId}`);
      }
      draft.appendChild(tpl.content.cloneNode(true));
    }

    if (swap === 'replace') target.replaceChildren(draft);
    else target.appendChild(draft);
    return draft;
  }

  function applySlotDelta(target, txId, { template, slot, chunk }, swap) {
    const draft = ensureDraftNode(target, txId, template, swap);
    const slotEl = slot
      ? draft.querySelector(`[slot="${slot}"], [data-slot="${slot}"]`)
      : draft;
    if (slotEl) slotEl.textContent += chunk; // Asla innerHTML kullanılmaz
  }

  async function requestHumanApproval(agentEl, payload, gatewayOrigin) {
    // approval_token yalnızca bellek içinde tutulur; DOM'a veya storage'a yazılmaz.
    const approvalToken = payload.approval_token;
    const toolEl = agentEl.querySelector(`tool[name="${payload.tool}"]`);
    const dialogSel = toolEl?.getAttribute('require-approval');
    const dialog = dialogSel
      ? document.querySelector(dialogSel)
      : document.querySelector('dialog[role="agent-approval"]');

    let decision = 'deny';
    if (dialog && typeof dialog.showModal === 'function') {
      const nameSlot = dialog.querySelector('[name="tool-name"], [data-slot="tool-name"]');
      const argsSlot = dialog.querySelector('[name="tool-args"], [data-slot="tool-args"]');
      if (nameSlot) nameSlot.textContent = payload.tool;
      if (argsSlot) argsSlot.textContent = JSON.stringify(payload.args, null, 2);

      decision = await new Promise(resolve => {
        dialog.addEventListener(
          'close',
          () => resolve(dialog.returnValue === 'approve' ? 'approve' : 'deny'),
          { once: true }
        );
        dialog.showModal();
      });
    }

    await fetch(`${gatewayOrigin}/cproc/tx/${payload.tx_id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        call_id: payload.call_id,
        decision,
        ...(approvalToken ? { approval_token: approvalToken } : {})
      })
    });
  }

  async function streamSSE(url, body, signal, onEvent) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok || !res.body) throw new Error(`Gateway hatası: ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || '';

      for (const frame of frames) {
        let eventType = 'message';
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventType = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length) onEvent(eventType, JSON.parse(dataLines.join('\n')));
      }
    }
  }

  const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        reject(new Error(`Dosya boyutu 4 MB sınırını aşıyor: ${file.name}`));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(`Dosya okunamadı: ${file.name}`));
      reader.readAsDataURL(file);
    });
  }

  async function extractFormPayload(form) {
    const inputs = {};
    const attachments = [];
    for (const [key, val] of new FormData(form).entries()) {
      if (val instanceof File) {
        if (val.size > 0 && val.type.startsWith('image/')) {
          const dataUrl = await readFileAsDataUrl(val);
          attachments.push({ name: val.name, mime: val.type, data_url: dataUrl });
        }
      } else {
        inputs[key] = val;
      }
    }
    return { inputs, attachments };
  }

  async function runTransaction({ agentEl, targetEl, inputs, attachments = [], swap = 'replace' }) {
    const src = agentEl.getAttribute('src');
    if (!src) return;

    activeControllers.get(targetEl)?.abort();
    const controller = new AbortController();
    activeControllers.set(targetEl, controller);

    const txId = `tx_${crypto.randomUUID().slice(0, 8)}`;
    const backupNodes = swap === 'replace' ? Array.from(targetEl.childNodes) : null;
    const templates = (agentEl.getAttribute('allow-templates') || '')
      .split(',')
      .map(s => s.trim().replace(/^#/, ''))
      .filter(Boolean);

    const memoryMode = (agentEl.getAttribute('memory') || 'none').trim().toLowerCase();
    const sessionId = memoryMode === 'session' ? resolveSessionId(agentEl, src) : undefined;
    const context = extractContext(agentEl.getAttribute('context'));
    if (memoryMode === 'dom') {
      const domMemory = extractDomMemory(targetEl);
      if (domMemory) context.__dom_memory = domMemory;
    }

    const endpoint = new URL(src, window.location.origin);
    targetEl.dataset.agentState = 'thinking';
    delete targetEl.dataset.agentConfidence;

    const rollback = () => {
      targetEl.querySelectorAll(`[data-tx-draft="${txId}"]`).forEach(n => n.remove());
      if (backupNodes) targetEl.replaceChildren(...backupNodes);
      targetEl.dataset.agentState = 'rollback';
    };

    try {
      await streamSSE(
        endpoint.href,
        {
          tx_id: txId,
          memory: memoryMode,
          ...(sessionId ? { session_id: sessionId } : {}),
          inputs,
          ...(attachments.length ? { attachments } : {}),
          context,
          templates
        },
        controller.signal,
        (event, data) => {
          if (event === 'state') {
            targetEl.dataset.agentState = data.state;
          } else if (event === 'slot-delta') {
            targetEl.dataset.agentState = 'streaming';
            applySlotDelta(targetEl, txId, data, swap);
          } else if (event === 'approval-required') {
            targetEl.dataset.agentState = 'awaiting-approval';
            requestHumanApproval(agentEl, data, endpoint.origin);
          } else if (event === 'commit') {
            targetEl.querySelectorAll(`[data-tx-draft="${txId}"]`).forEach(n => {
              delete n.dataset.txDraft;
            });
            targetEl.dataset.agentState = 'idle';
            if (data.confidence) targetEl.dataset.agentConfidence = data.confidence;
            if (data.mutated) {
              void refreshContextFromServer(agentEl.getAttribute('context'));
            }
          } else if (event === 'partial-commit') {
            targetEl.querySelectorAll(`[data-tx-draft="${txId}"]`).forEach(n => n.remove());
            if (backupNodes) targetEl.replaceChildren(...backupNodes);
            targetEl.dataset.agentState = 'partial-commit';
            if (data.mutated) {
              void refreshContextFromServer(agentEl.getAttribute('context'));
            }
          } else if (event === 'rollback') {
            rollback();
          }
        }
      );
    } catch (err) {
      if (err.name !== 'AbortError') rollback();
    }
  }

  document.addEventListener('submit', async e => {
    const form = e.target;
    const action = form.getAttribute?.('action') || '';
    if (!action.startsWith('agent:#')) return;
    e.preventDefault();

    const agentEl = document.getElementById(action.slice('agent:#'.length));
    const targetEl = document.querySelector(form.getAttribute('target') || 'output');
    if (!agentEl || !targetEl) return;

    const swap = form.getAttribute('swap') || 'replace';
    try {
      const { inputs, attachments } = await extractFormPayload(form);
      runTransaction({ agentEl, targetEl, inputs, attachments, swap });
    } catch {
      targetEl.dataset.agentState = 'rollback';
    }
  });

  document.addEventListener('input', e => {
    const srcId = e.target.id;
    if (!srcId) return;

    document.querySelectorAll(`output[agent][for~="${srcId}"]`).forEach(outEl => {
      const trigger = outEl.getAttribute('trigger') || '';
      const match = trigger.match(/^idle\((\d+)ms\)$/);
      if (!match) return;

      clearTimeout(debounceTimers.get(outEl));
      debounceTimers.set(
        outEl,
        setTimeout(() => {
          const agentId = outEl.getAttribute('agent').replace(/^#/, '');
          const agentEl = document.getElementById(agentId);
          if (!agentEl) return;

          const inputs = {};
          let combinedLen = 0;
          for (const id of outEl.getAttribute('for').split(/\s+/)) {
            const el = document.getElementById(id);
            if (el) {
              const val = (el.value ?? el.textContent ?? '').trim();
              inputs[id] = val;
              combinedLen += val.length;
            }
          }
          if (combinedLen < 6) return;
          runTransaction({ agentEl, targetEl: outEl, inputs, swap: 'replace' });
        }, Number(match[1]))
      );
    });
  });
})();
