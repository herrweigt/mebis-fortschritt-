/* Chrome-Service-Worker: Zeitplan, Symbol, Tabs, Speicher.
   Das Abrufen und Auslesen der Mebis-Seiten läuft im unsichtbaren Hilfsdokument
   offscreen.html (dort gibt es DOMParser). Dieses greift über Nachrichten an
   diesen Service Worker auf Speicher und Tabs zu. Keine Verbindung außer zu lernplattform.bycs.de. */
const HOST = 'https://lernplattform.bycs.de';
const ALARM = 'mf-refresh';
const SETTINGS_DEFAULT = { intervalMin: 120, autoRefresh: true };

let creating = null;
async function ensureOffscreen() {
  const has = chrome.offscreen.hasDocument ? await chrome.offscreen.hasDocument() : false;
  if (has) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['DOM_PARSER'],
      justification: 'Berichte der ByCS-Lernplattform lokal auslesen'
    }).catch(e => { if (!/single offscreen|only a single|already/i.test(String(e && e.message))) throw e; })
      .finally(() => { creating = null; });
  }
  await creating;
}

async function startRefresh() {
  await ensureOffscreen();
  chrome.runtime.sendMessage({ type: 'mf-refresh', to: 'offscreen' }).catch(() => {});
}

async function updateBadge() {
  const st = await chrome.storage.local.get({ status: {} });
  const login = Object.values(st.status).some(s => s.state === 'login');
  await chrome.action.setBadgeText({ text: login ? '!' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#c0392b' });
  await chrome.action.setTitle({ title: login ? 'Mebis-Fortschritt: bitte in der Lernplattform einloggen' : 'Mebis-Fortschritt' });
}

async function schedule() {
  const { settings } = await chrome.storage.local.get({ settings: SETTINGS_DEFAULT });
  await chrome.alarms.clear(ALARM);
  if (settings.autoRefresh) {
    const p = Math.max(15, Number(settings.intervalMin) || 120);
    await chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: p });
  }
}

// Stellvertreter-Aufrufe aus dem Hilfsdokument
const PROXY = {
  'storage.get': d => chrome.storage.local.get(d),
  'storage.set': o => chrome.storage.local.set(o),
  'tabs.query': q => chrome.tabs.query(q),
  'tabs.sendMessage': (id, m) => chrome.tabs.sendMessage(id, m),
  'badge.text': o => chrome.action.setBadgeText(o),
  'badge.color': o => chrome.action.setBadgeBackgroundColor(o),
  'badge.title': o => chrome.action.setTitle(o)
};

chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (!msg || msg.to === 'offscreen') return;
  let p = null;
  if (msg.to === 'sw' && PROXY[msg.op]) {
    p = Promise.resolve().then(() => PROXY[msg.op](...(msg.args || []))).then(v => ({ v }), e => ({ __err: String(e && e.message || e) }));
  }
  else if (msg.type === 'mf-ensure') p = ensureOffscreen().then(() => ({ ok: true }));
  else if (msg.type === 'mf-reschedule') p = schedule().then(() => true);
  else if (msg.type === 'mf-badge') p = updateBadge().then(() => true);
  if (!p) return;
  p.then(send, e => send({ error: String(e && e.message || e) }));
  return true;
});

chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM) startRefresh(); });
chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);

// Nach dem Einloggen automatisch nachladen, wenn vorher die Anmeldung fehlte
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.url || !tab.url.startsWith(HOST)) return;
  if (/login|auth/i.test(tab.url)) return;
  const st = await chrome.storage.local.get({ status: {} });
  if (Object.values(st.status).some(s => s.state === 'login')) startRefresh();
});

chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }));
