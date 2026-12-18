// content.js — mail.google.com üzerinde açık olan e-postayı okur ve onaylı yanıtı yanıt kutusuna aktarır (0 innerHTML)

function readActiveGmailThread() {
  const subjectEl = document.querySelector('h2.hP');
  const senderEl = document.querySelector('span.gD[email]') || document.querySelector('span[email]');
  const bodyEls = Array.from(document.querySelectorAll('div.a3s.aiL, div.a3s'));
  const lastBody = bodyEls.length ? bodyEls[bodyEls.length - 1] : null;

  const subject = subjectEl?.textContent?.trim() || '';
  const senderName = senderEl?.getAttribute('name') || senderEl?.textContent?.trim() || '';
  const senderEmail = senderEl?.getAttribute('email') || '';
  const body = (lastBody?.innerText || lastBody?.textContent || '').trim().slice(0, 6000);

  if (!subject && !body) {
    return {
      ok: false,
      error: 'Gmail içinde açık bir e-posta bulunamadı. Lütfen önce bir e-posta açın.'
    };
  }

  return {
    ok: true,
    subject,
    sender: senderEmail ? `${senderName} <${senderEmail}>`.trim() : senderName,
    senderEmail,
    body
  };
}

function insertIntoGmailReplyBox(text) {
  let box = document.querySelector('div[role="textbox"][aria-label*="Mesaj"], div[role="textbox"][aria-label*="Message"], div.Am.Al.editable');
  if (!box) {
    // Yanıt kutusu kapalıysa Gmail'in yerel Yanıtla (Reply) butonunu tıklamayı dene
    const replyBtn = document.querySelector('span[role="link"].ams.bkH, div[aria-label="Yanıtla"], div[aria-label="Reply"]');
    if (replyBtn) replyBtn.click();
    return {
      ok: false,
      needRetry: true,
      error: 'Gmail yanıt kutusu açıldı. Bir saniye sonra tekrar "Gmail Yanıt Kutusuna Aktar" tuşuna basın.'
    };
  }
  box.focus();
  // Sıfır innerHTML: yalnızca güvenli düz metin yerleştirme
  if (typeof document.execCommand === 'function') {
    document.execCommand('insertText', false, text);
  } else {
    box.textContent = text;
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'DVCR_READ_GMAIL') {
    sendResponse(readActiveGmailThread());
    return true;
  }
  if (msg?.type === 'DVCR_INSERT_REPLY') {
    sendResponse(insertIntoGmailReplyBox(String(msg.text || '')));
    return true;
  }
  return false;
});
