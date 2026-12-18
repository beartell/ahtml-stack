// background.js — Araç çubuğu simgesine tıklandığında Gmail Yan Panelini açar
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});
