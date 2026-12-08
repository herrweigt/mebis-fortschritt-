/* Chrome-Hilfsdokument: stellt der gemeinsamen background.js ein „browser“-Objekt bereit.
   Speicher, Tabs und Symbol laufen über den Service Worker (im Hilfsdokument nicht verfügbar). */
(() => {
  const call = (op, ...args) => chrome.runtime.sendMessage({ to: 'sw', op, args }).then(r => {
    if (r && r.__err) throw new Error(r.__err);
    return r ? r.v : undefined;
  });
  const noop = { addListener() {} };
  globalThis.mfApi = {
    storage: { local: { get: d => call('storage.get', d), set: o => call('storage.set', o) } },
    tabs: {
      query: q => call('tabs.query', q),
      sendMessage: (id, m) => call('tabs.sendMessage', id, m),
      onUpdated: noop, create() {}
    },
    alarms: { clear: () => Promise.resolve(), create() {}, onAlarm: noop },
    browserAction: {
      setBadgeText: o => call('badge.text', o),
      setBadgeBackgroundColor: o => call('badge.color', o),
      setTitle: o => call('badge.title', o),
      onClicked: noop
    },
    runtime: {
      onInstalled: noop, onStartup: noop,
      getURL: p => chrome.runtime.getURL(p),
      onMessage: {
        addListener(fn) {
          chrome.runtime.onMessage.addListener((msg, sender, send) => {
            if (!msg || msg.to !== 'offscreen') return;
            const r = fn(msg);
            if (!r || typeof r.then !== 'function') return;
            r.then(send, e => send({ error: String(e && e.message || e) }));
            return true;
          });
        }
      }
    }
  };
})();
