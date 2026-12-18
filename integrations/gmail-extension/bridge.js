// bridge.js — Açık Gmail sekmesi ile A-HTML yan panel DOM'u arasındaki minimal köprü (0 innerHTML)

const GATEWAY = 'http://127.0.0.1:3000';
const statusEl = document.getElementById('gw-status');
const senderEl = document.getElementById('gm-sender');
const subjectEl = document.getElementById('gm-subject');
const bodyEl = document.getElementById('gm-body');
const msgEl = document.getElementById('bridge-msg');

async function checkGateway() {
  try {
    const res = await fetch(`${GATEWAY}/internal/gmail/status`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    statusEl.textContent = data.mode === 'gmail-api' ? 'Gmail API' : 'DVCR Hazır';
    statusEl.className = 'sp-pill ok';
  } catch {
    statusEl.textContent = 'Gateway Kapalı';
    statusEl.className = 'sp-pill err';
    msgEl.textContent = 'Yerel DVCR sunucusunu TRUSTED_CLIENT_ORIGINS=chrome-extension://* ile başlatın.';
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function readGmail() {
  msgEl.textContent = '';
  const tab = await getActiveTab();
  if (!tab?.id || !String(tab.url || '').startsWith('https://mail.google.com/')) {
    msgEl.textContent = 'Lütfen önce bir https://mail.google.com sekmesi açın.';
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'DVCR_READ_GMAIL' }, res => {
    if (chrome.runtime.lastError || !res) {
      msgEl.textContent = 'Gmail sekmesini bir kez yenileyip (F5) tekrar deneyin.';
      return;
    }
    if (!res.ok) {
      msgEl.textContent = res.error;
      return;
    }
    senderEl.textContent = res.sender || '—';
    subjectEl.textContent = res.subject || '—';
    bodyEl.textContent = res.body || '';
    msgEl.textContent = 'E-posta güvenli bağlama yüklendi (DLP aktif).';
  });
}

async function insertReply() {
  const replySlot = document.querySelector('#gmail-cikti [slot="mesaj"]');
  const text = (replySlot?.textContent || '').trim();
  if (!text) {
    msgEl.textContent = 'Önce DVCR ile bir yanıt taslağı üretin.';
    return;
  }
  const tab = await getActiveTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'DVCR_INSERT_REPLY', text }, res => {
    if (chrome.runtime.lastError || !res) {
      msgEl.textContent = 'Gmail sekmesine ulaşılamadı.';
      return;
    }
    msgEl.textContent = res.ok ? 'Yanıt Gmail kutusuna aktarıldı.' : res.error;
  });
}

document.getElementById('btn-read-gmail').addEventListener('click', readGmail);
document.getElementById('btn-insert-gmail').addEventListener('click', insertReply);

void checkGateway();
void readGmail();
