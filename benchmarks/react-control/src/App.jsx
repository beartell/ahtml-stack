import React, { useEffect, useRef, useState } from 'react';

function sanitizeInvoicesForModel(rows) {
  return rows.map(({ id, musteri, tutar, durum }) => ({
    id,
    musteri,
    tutar,
    durum
  }));
}

export default function App() {
  const [invoices, setInvoices] = useState([]);
  const [question, setQuestion] = useState('');
  const [cards, setCards] = useState([]);
  const [draftCard, setDraftCard] = useState(null);
  const [agentState, setAgentState] = useState('idle');
  const [pendingApproval, setPendingApproval] = useState(null);
  const [statusMessage, setStatusMessage] = useState('');
  const abortRef = useRef(null);

  async function loadInvoices() {
    const res = await fetch('/api/invoices', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.invoices)) {
      setInvoices(data.invoices);
    }
  }

  useEffect(() => {
    void loadInvoices();
  }, []);

  async function sendDecision(decision) {
    if (!pendingApproval) return;
    const current = pendingApproval;
    setPendingApproval(null);
    await fetch(`/api/tx/${current.tx_id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_id: current.call_id, decision })
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const prompt = question.trim();
    if (!prompt) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const txId = `rx_${crypto.randomUUID().slice(0, 8)}`;
    setAgentState('thinking');
    setStatusMessage('');
    setDraftCard(null);

    try {
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream'
        },
        body: JSON.stringify({
          tx_id: txId,
          soru: prompt,
          invoices: sanitizeInvoicesForModel(invoices)
        }),
        signal: controller.signal
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let activeDraft = null;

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
          if (!dataLines.length) continue;
          const data = JSON.parse(dataLines.join('\n'));

          if (eventType === 'state') {
            setAgentState(data.state);
          } else if (eventType === 'slot-delta') {
            setAgentState('streaming');
            if (!activeDraft) {
              activeDraft = {
                id: txId,
                template: data.template || 'ozet-karti',
                baslik: '',
                icerik: '',
                kaynak: ''
              };
            }
            activeDraft = {
              ...activeDraft,
              [data.slot]: (activeDraft[data.slot] || '') + data.chunk
            };
            setDraftCard(activeDraft);
          } else if (eventType === 'approval-required') {
            setAgentState('awaiting-approval');
            setPendingApproval(data);
          } else if (eventType === 'commit') {
            if (activeDraft) {
              const committed = activeDraft;
              setCards(prev => [...prev, committed]);
              activeDraft = null;
              setDraftCard(null);
            }
            setAgentState('idle');
            if (data.mutated) {
              await loadInvoices();
            }
          } else if (eventType === 'rollback') {
            activeDraft = null;
            setDraftCard(null);
            setPendingApproval(null);
            setAgentState('rollback');
            setStatusMessage('İşlem geri alındı (ROLLBACK).');
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        setDraftCard(null);
        setPendingApproval(null);
        setAgentState('rollback');
        setStatusMessage('İstek başarısız oldu (ROLLBACK).');
      }
    }
  }

  return (
    <main>
      <header>
        <h1>React Kontrol — Fatura HITL Masası</h1>
        <p>Eşdeğer 5 özellik: gizli sütun izolasyonu · SSE streaming · HITL onay modalı · rollback · canlı SQLite yenileme</p>
      </header>

      <table>
        <thead>
          <tr>
            <th>Fatura ID</th>
            <th>Müşteri</th>
            <th>Tutar (TL)</th>
            <th>Durum</th>
            <th className="secret-col">İç Not (Modele Gitmez)</th>
          </tr>
        </thead>
        <tbody>
          {invoices.map(row => (
            <tr key={row.id}>
              <td>{row.id}</td>
              <td>{row.musteri}</td>
              <td>{row.tutar}</td>
              <td>{row.durum}</td>
              <td className="secret-col">{row.ic_not}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <form onSubmit={handleSubmit}>
        <input
          type="text"
          value={question}
          onChange={e => setQuestion(e.target.value)}
          placeholder="Örn: Gecikmiş faturaları özetle veya 104 numaralı faturayı İşaretlendi yap"
          required
        />
        <button type="submit">Çalıştır</button>
      </form>

      <section className="output" data-state={agentState} aria-live="polite">
        {cards.map(card => (
          <article
            key={card.id}
            className={card.template === 'uyari-karti' ? 'card card-warn' : 'card'}
          >
            <h3>{card.baslik}</h3>
            <p>{card.icerik}</p>
            <small>{card.kaynak}</small>
          </article>
        ))}
        {draftCard && (
          <article className={draftCard.template === 'uyari-karti' ? 'card card-warn' : 'card'}>
            <h3>{draftCard.baslik}</h3>
            <p>{draftCard.icerik}</p>
            <small>{draftCard.kaynak}</small>
          </article>
        )}
        {statusMessage && <small>{statusMessage}</small>}
      </section>

      {pendingApproval && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal-box">
            <h3>Araç Çalıştırma Onayı</h3>
            <p>
              Model şu yazma aracını çalıştırmak istiyor: <strong>{pendingApproval.tool}</strong>
            </p>
            <pre>{JSON.stringify(pendingApproval.args, null, 2)}</pre>
            <div className="modal-actions">
              <button type="button" className="btn-deny" onClick={() => sendDecision('deny')}>
                Reddet (Rollback)
              </button>
              <button type="button" onClick={() => sendDecision('approve')}>
                Onayla (Commit)
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
