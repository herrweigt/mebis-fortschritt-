/* Chrome: API-Objekt „mfApi“ für das Dashboard. Abrufe gehen an das Hilfsdokument. */
globalThis.mfApi = (() => {
  const TO_OFFSCREEN = new Set(['mf-refresh', 'mf-bin', 'mf-text']);
  return {
    storage: chrome.storage,
    runtime: {
      getURL: p => chrome.runtime.getURL(p),
      async sendMessage(msg) {
        if (msg && TO_OFFSCREEN.has(msg.type)) {
          await chrome.runtime.sendMessage({ type: 'mf-ensure' });
          return chrome.runtime.sendMessage({ ...msg, to: 'offscreen' });
        }
        return chrome.runtime.sendMessage(msg);
      }
    }
  };
})();
