#!/usr/bin/env node
/**
 * examples/dvcr-cli.mjs — Zero-Dependency Headless DVCR CLI Client (0 HTML, 0 Browser)
 *
 * Works against ANY RFC-0001 Protocol v0.4 DVCR runtime (Node, Go, Java, C#, Rust, C11, C++20, Python 3).
 * Streams live SSE slots to stdout and handles cryptographic HMAC-SHA256 HITL approvals interactively in the terminal.
 *
 * Usage:
 *   node examples/dvcr-cli.mjs <cproc-id> "<intent>" [--url http://127.0.0.1:3000] [--actor user@corp] [--token <jwt>] [--context '{"key":"val"}']
 *
 * Examples:
 *   node examples/dvcr-cli.mjs kanban-asistan "TSK-102'yi Tamamlandı kolonuna taşı"
 *   node examples/dvcr-cli.mjs form-asistan "Yarın 14:00 için B Blok odaya projeksiyon talep ediyorum, yüksek öncelikli"
 *   node examples/dvcr-cli.mjs belge-asistan "Bu metni sadeleştir" --context '{"taslak":"TCKN 10000000146 ile giriş yapıldı."}'
 */

import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import crypto from 'node:crypto';

function parseArgs(argv) {
  const opts = {
    cproc: '',
    intent: '',
    url: process.env.DVCR_URL || 'http://127.0.0.1:3000',
    actor: process.env.DVCR_ACTOR || 'cli-operator@local',
    bearer: process.env.DVCR_BEARER_TOKEN || '',
    context: {},
    templates: [],
    autoDecision: ''
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--actor' && argv[i + 1]) opts.actor = argv[++i];
    else if (a === '--token' && argv[i + 1]) opts.bearer = argv[++i];
    else if (a === '--context' && argv[i + 1]) opts.context = JSON.parse(argv[++i]);
    else if (a === '--templates' && argv[i + 1]) opts.templates = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--auto-approve') opts.autoDecision = 'approve';
    else if (a === '--auto-deny') opts.autoDecision = 'deny';
    else positional.push(a);
  }
  opts.cproc = positional[0] || '';
  opts.intent = positional.slice(1).join(' ').trim();
  return opts;
}

export async function runDvcrCli(opts) {
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  const baseUrl = opts.url.replace(/\/+$/, '');
  const txId = `tx_cli_${crypto.randomUUID().slice(0, 8)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Origin: baseUrl
  };
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  else if (opts.actor) headers['X-Forwarded-User'] = opts.actor;

  const res = await fetchFn(`${baseUrl}/cproc/${encodeURIComponent(opts.cproc)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      tx_id: txId,
      inputs: { komut: opts.intent },
      context: opts.context,
      ...(opts.templates.length ? { templates: opts.templates } : {})
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`DVCR HTTP ${res.status}: ${errText}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastSlot = null;
  let finalEvent = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() || '';

    for (const frame of frames) {
      let ev = 'message';
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) continue;
      const data = JSON.parse(dataLines.join('\n'));

      if (ev === 'slot-delta') {
        if (data.slot !== lastSlot) {
          if (lastSlot !== null) output.write('\n');
          output.write(`[${data.slot}] `);
          lastSlot = data.slot;
        }
        output.write(data.chunk || '');
      } else if (ev === 'approval-required') {
        if (lastSlot !== null) {
          output.write('\n');
          lastSlot = null;
        }
        console.log('\n--- HITL APPROVAL REQUIRED (RFC-0001 Protocol v0.4) ---');
        console.log(`Tool        : ${data.tool}`);
        console.log(`Args SHA256 : ${data.args_sha256 || '(n/a)'}`);
        console.log(`Args        : ${JSON.stringify(data.args)}`);

        let decision = opts.autoDecision;
        if (!decision) {
          const rl = readline.createInterface({ input, output });
          try {
            const ans = (await rl.question('Onaylıyor musunuz? [e/H]: ')).trim().toLowerCase();
            decision = ans === 'e' || ans === 'evet' || ans === 'y' || ans === 'yes' ? 'approve' : 'deny';
          } finally {
            rl.close();
          }
        }

        const decHeaders = { 'Content-Type': 'application/json', Origin: baseUrl };
        if (opts.bearer) decHeaders.Authorization = `Bearer ${opts.bearer}`;
        else if (opts.actor) decHeaders['X-Forwarded-User'] = opts.actor;

        const decRes = await fetchFn(`${baseUrl}/cproc/tx/${encodeURIComponent(data.tx_id)}/decision`, {
          method: 'POST',
          headers: decHeaders,
          body: JSON.stringify({
            call_id: data.call_id,
            decision,
            approval_token: data.approval_token
          })
        });
        console.log(`Decision    : ${decision.toUpperCase()} (HTTP ${decRes.status})`);
        console.log('-------------------------------------------------------');
      } else if (ev === 'commit' || ev === 'partial-commit' || ev === 'rollback') {
        if (lastSlot !== null) {
          output.write('\n');
          lastSlot = null;
        }
        finalEvent = { event: ev, data };
        console.log(`\n=> [${ev.toUpperCase()}] tx=${data.tx_id || txId} mutated=${Boolean(data.mutated)}`);
      }
    }
  }
  return finalEvent;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.cproc || !opts.intent) {
    console.error('Usage: node examples/dvcr-cli.mjs <cproc-id> "<intent>" [--url http://127.0.0.1:3000]');
    process.exit(1);
  }
  runDvcrCli(opts).catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
