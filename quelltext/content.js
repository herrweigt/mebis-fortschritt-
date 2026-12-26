/* Läuft nur auf lernplattform.bycs.de (Firefox und Chrome). Ruft im Namen der
   geöffneten Seite ausgewählte Seiten derselben Plattform ab (Berichte, Kursübersicht,
   Abgabedateien), damit die bestehende Anmeldung genutzt wird. Keine anderen Ziele. */
const MF_API = globalThis.chrome && globalThis.chrome.runtime ? globalThis.chrome : globalThis.browser;
const MF_HOST = 'https://lernplattform.bycs.de';
const MF_ALLOWED = [
  MF_HOST + '/mod/quiz/',
  MF_HOST + '/mod/assign/',
  MF_HOST + '/course/overview.php',
  MF_HOST + '/course/view.php',
  MF_HOST + '/group/overview.php',
  MF_HOST + '/mod/data/view.php',
  MF_HOST + '/mod/data/edit.php?d=',
  MF_HOST + '/mod/data/templates.php?d=',
  MF_HOST + '/mod/data/export.php',
  MF_HOST + '/grade/export/txt/',
  MF_HOST + '/grade/report/grader/',
  MF_HOST + '/grade/report/singleview/'
];

// Firefox: content.fetch läuft im Namen der Seite; Chrome: fetch im Content-Script ist bereits gleicher Ursprung
const mfFetch = (u, o) => (typeof content !== 'undefined' && content && content.fetch) ? content.fetch(u, o) : fetch(u, o);
const mfRun = (url, opts, read) => mfFetch(url, opts).then(read).catch(() => fetch(url, opts).then(read));
const asText = async res => ({ ok: res.ok, status: res.status, type: res.headers.get('content-type') || '', url: res.url, text: await res.text() });

function mfHandle(msg) {
  if (!msg) return null;
  const url = String(msg.url || '');

  if (msg.type === 'mf-fetch') {
    if (!MF_ALLOWED.some(p => url.startsWith(p))) return null;
    return mfRun(url, { credentials: 'include', cache: 'no-store' }, asText);
  }

  if (msg.type === 'mf-post') {
    if (![MF_HOST + '/grade/export/txt/', MF_HOST + '/mod/data/export.php'].some(p => url.startsWith(p))) return null;
    return mfRun(url, {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: String(msg.body || '')
    }, asText);
  }

  if (msg.type === 'mf-fetch-bin') {
    if (!url.startsWith(MF_HOST + '/pluginfile.php/')) return null;
    return mfRun(url, { credentials: 'include', cache: 'no-store' }, async res => {
      const type = res.headers.get('content-type') || '';
      if (!res.ok || /text\/html/i.test(type)) throw new Error('keine Datei');
      const blob = await res.blob();
      const dataUrl = await new Promise((ok, fail) => {
        const fr = new FileReader();
        fr.onload = () => ok(String(fr.result));
        fr.onerror = fail;
        fr.readAsDataURL(blob);
      });
      return { type, b64: dataUrl.slice(dataUrl.indexOf(',') + 1) };
    });
  }
  return null;
}

MF_API.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const p = mfHandle(msg);
  if (!p) return;
  // sendResponse + return true funktioniert in Firefox und Chrome gleichermaßen
  p.then(sendResponse, e => sendResponse({ error: String(e && e.message || e) }));
  return true;
});
