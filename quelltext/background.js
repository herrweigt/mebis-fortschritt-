/* Hintergrund: findet Tests und Aufgaben eines Kurses, holt regelmäßig deren
   Berichte und speichert Status/Punkte lokal. Abgabedateien werden NICHT
   gespeichert, sondern nur auf Anforderung zum Anzeigen geladen.
   Einziger Netzwerkzugriff: https://lernplattform.bycs.de (siehe manifest.json). */
const HOST = 'https://lernplattform.bycs.de';
const ALARM = 'mf-refresh';
const DEFAULTS = {
  courses: [],   // [{id, label, groupName}]  – derselbe Kurs darf mehrfach (je Gruppe) vorkommen
  data: {},      // {courseId: {fetchedAt, title, groups, activities:[name], meta:{name:{type,cmid,max}}, students:{name:{act:cell}}}}
  status: {},    // {courseId: {state, msg, at}}
  settings: { intervalMin: 120, autoRefresh: true },
  lastRun: null
};
const pause = ms => new Promise(r => setTimeout(r, ms));
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
// Text einer Zelle mit Leerzeichen zwischen den Teilen ("abgegeben" + "Bewertet" nicht zusammenkleben)
const cellText = el => {
  if (!el) return '';
  const parts = [];
  const w = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) parts.push(w.currentNode.nodeValue);
  return clean(parts.join(' '));
};
const absUrl = h => { try { return new URL(h, HOST).href; } catch (e) { return ''; } };
let running = null;

/* ---------- Warteschlange ----------
   Beim Aktualisieren laufen höchstens MAX_PARALLEL Anfragen gleichzeitig, mit kleinem
   Mindestabstand. Meldet die Plattform Überlastung, wird gewartet und nur noch einzeln abgerufen. */
const MAX_PARALLEL = 3, MIN_GAP = 200, TIMEOUT = 90000;
const queue = { jobs: [], active: 0, max: MAX_PARALLEL, next: 0, stop: false, count: 0, timer: null };
const loginError = () => new FetchError('login', 'Nicht angemeldet – bitte in der Lernplattform einloggen.');

function pump() {
  if (queue.stop) { queue.jobs.splice(0).forEach(j => j.fail(loginError())); return; }
  while (queue.jobs.length && queue.active < queue.max) {
    const wait = queue.next - Date.now();
    if (wait > 0) {
      if (!queue.timer) queue.timer = setTimeout(() => { queue.timer = null; pump(); }, wait);
      return;
    }
    queue.next = Date.now() + MIN_GAP;
    const j = queue.jobs.shift();
    queue.active++;
    j.run().then(j.ok, j.fail).finally(() => { queue.active--; queue.count++; showProgress(); pump(); });
  }
}

function withTimeout(p) {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new FetchError('error', 'Zeitüberschreitung – die Lernplattform hat nicht geantwortet.')), TIMEOUT); })])
    .finally(() => clearTimeout(t));
}

function queued(fn) {
  const once = () => withTimeout(fn());
  return new Promise((ok, fail) => {
    queue.jobs.push({ ok, fail, run: async () => {
      let r = await once();
      if (r && [429, 502, 503, 504].includes(r.status)) {
        queue.max = 1;
        queue.next = Date.now() + 5000;
        await pause(5000);
        r = await once();
      }
      return r;
    } });
    pump();
  });
}

// Fortschritt für das Dashboard (höchstens einmal pro Sekunde)
const prog = { on: false, done: 0, total: 0, last: 0 };
function showProgress(force) {
  if (!prog.on || (!force && Date.now() - prog.last < 1000)) return;
  prog.last = Date.now();
  browser.storage.local.set({ progress: { done: prog.done, total: prog.total, pages: queue.count, at: prog.last } });
}

/* ---------- Abruf ---------- */
async function fetchPage(url) {
  // 1. über einen offenen Lernplattform-Tab (nutzt sicher die Anmeldung)
  try {
    const tabs = await browser.tabs.query({ url: HOST + '/*' });
    for (const t of tabs) {
      try {
        const r = await browser.tabs.sendMessage(t.id, { type: 'mf-fetch', url });
        if (r && typeof r.text === 'string') return r;
      } catch (e) { /* nächster Tab */ }
    }
  } catch (e) { /* ignorieren */ }
  // 2. direkt aus der Erweiterung
  const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
  return { ok: res.ok, status: res.status, type: res.headers.get('content-type') || '', url: res.url, text: await res.text() };
}

async function postForm(url, body) {
  try {
    const tabs = await browser.tabs.query({ url: HOST + '/*' });
    for (const t of tabs) {
      try {
        const r = await browser.tabs.sendMessage(t.id, { type: 'mf-post', url, body });
        if (r && typeof r.text === 'string') return r;
      } catch (e) { /* nächster Tab */ }
    }
  } catch (e) { /* ignorieren */ }
  const res = await fetch(url, {
    method: 'POST', credentials: 'include', cache: 'no-store',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
  });
  return { ok: res.ok, status: res.status, type: res.headers.get('content-type') || '', url: res.url, text: await res.text() };
}

function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Abgabedatei nur in den Arbeitsspeicher laden (kein Download, kein Cache)
async function fetchBinary(url) {
  if (!url.startsWith(HOST + '/pluginfile.php/')) throw new Error('Unzulässige Adresse');
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
    const type = res.headers.get('content-type') || '';
    if (res.ok && !/text\/html/i.test(type)) return { type, b64: toB64(await res.arrayBuffer()) };
  } catch (e) { /* zweiter Weg */ }
  const tabs = await browser.tabs.query({ url: HOST + '/*' });
  for (const t of tabs) {
    try {
      const r = await browser.tabs.sendMessage(t.id, { type: 'mf-fetch-bin', url });
      if (r && r.b64) return r;
    } catch (e) { /* nächster Tab */ }
  }
  throw new Error('Datei konnte nicht geladen werden – bist du in der Lernplattform angemeldet?');
}

function pageInfo(r) {
  const t = /<title[^>]*>([^<]*)<\/title>/i.exec(r.text);
  const title = t ? clean(t[1]).slice(0, 80) : 'ohne Titel';
  let where = '?';
  try { const u = new URL(r.url); where = u.host + u.pathname; } catch (e) { /* */ }
  return `Seite „${title}“ (${where})`;
}

function isLogin(r) {
  let foreign = false;
  try { foreign = new URL(r.url).host !== new URL(HOST).host; } catch (e) { /* */ }
  return foreign || /\/login\/|anmelden|keycloak|idp|\/auth\//i.test(r.url) ||
    /<input[^>]+type=["']?password/i.test(r.text);
}

class FetchError extends Error {
  constructor(state, msg) { super(msg); this.state = state; }
}

// direct = am Rand der Warteschlange vorbei (Betrachter soll nicht auf das Aktualisieren warten)
async function getHtml(url, direct) {
  const r = direct ? await fetchPage(url) : await queued(() => fetchPage(url));
  if (isLogin(r)) { if (!direct) stopRun(); throw loginError(); }
  return r;
}
// Anmeldung abgelaufen: restliche Anfragen dieses Durchlaufs verwerfen
function stopRun() { queue.stop = true; pump(); }

function parseDoc(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('.accesshide, .sr-only, .visually-hidden').forEach(n => n.remove());
  return doc;
}

/* ---------- Tests und Aufgaben im Kurs finden ---------- */
const BUTTON_WORDS = /^(anzeigen|bewerten|ansehen|öffnen|alle abgaben anzeigen|abgaben)$/i;

function extractMods(html) {
  const doc = parseDoc(html);
  const found = { quiz: new Map(), assign: new Map() };
  doc.querySelectorAll('a[href*="/mod/"]').forEach(a => {
    const href = a.getAttribute('href') || '';
    const m = /\/mod\/(quiz|assign)\/(view|report)\.php\?(?:[^"']*&)?id=(\d+)/.exec(href);
    if (!m) return;
    const [, mod, page, cmid] = m;
    const text = clean(a.textContent);
    const usable = page === 'view' && !/[?&]action=/.test(href) && text && !BUTTON_WORDS.test(text);
    if (usable) found[mod].set(cmid, text);
    else if (!found[mod].has(cmid)) found[mod].set(cmid, '');
  });
  const h1 = doc.querySelector('.page-header-headings h1, header h1, h1');
  const fallback = { quiz: 'Test', assign: 'Aufgabe' };
  const list = mod => [...found[mod]].map(([cmid, name]) => ({ type: mod, cmid, name: name || `${fallback[mod]} ${cmid}` }));
  return { quiz: list('quiz'), assign: list('assign'), title: h1 ? clean(h1.textContent) : '' };
}

async function discoverActivities(courseId) {
  const acc = { quiz: new Map(), assign: new Map() };
  let title = '', lastInfo = '';
  const add = res => {
    title = title || res.title;
    for (const mod of ['quiz', 'assign']) {
      res[mod].forEach(x => {
        const prev = acc[mod].get(x.cmid);
        if (!prev || /^(Test|Aufgabe) \d+$/.test(prev.name)) acc[mod].set(x.cmid, x);
      });
    }
  };
  const tryUrl = async u => {
    const r = await getHtml(u);
    add(extractMods(r.text));
    lastInfo = pageInfo(r);
  };
  await tryUrl(`${HOST}/course/overview.php?id=${courseId}&expand[]=quiz&expand[]=assign`);
  if (!acc.quiz.size) await tryUrl(`${HOST}/mod/quiz/index.php?id=${courseId}`);
  if (!acc.assign.size) await tryUrl(`${HOST}/mod/assign/index.php?id=${courseId}`);
  if (!acc.quiz.size && !acc.assign.size) await tryUrl(`${HOST}/course/view.php?id=${courseId}`);
  const items = [...acc.quiz.values(), ...acc.assign.values()];
  if (!items.length) throw new FetchError('error', `Keine Tests oder Aufgaben im Kurs gefunden (zuletzt geprüft: ${lastInfo}).`);
  return { items, title };
}

/* ---------- Testbericht ---------- */
function quizReportUrl(cmid) {
  // Übersicht ohne Antworttexte, alle eingeschriebenen SuS mit UND ohne Versuch
  return `${HOST}/mod/quiz/report.php?id=${cmid}&mode=overview&attempts=enrolled_any` +
    `&onlygraded=0&stateinprogress=1&stateoverdue=1&statefinished=1&stateabandoned=1&download=csv`;
}

async function fetchQuiz(cmid) {
  const r = await queued(() => fetchPage(quizReportUrl(cmid)));
  if (MebisCSV.looksLikeQuizCSV(r.text)) return MebisCSV.parseQuiz(r.text);
  if (isLogin(r)) { stopRun(); throw loginError(); }
  throw new FetchError('error', `Testbericht nicht als CSV erhalten – ${pageInfo(r)}.`);
}

/* ---------- Aufgaben (mod/assign/view.php?action=grading) ---------- */
function gradingUrl(cmid, page) {
  return `${HOST}/mod/assign/view.php?id=${cmid}&action=grading` + (page ? `&page=${page}` : '');
}

function assignStatus(text) {
  const t = text.toLowerCase();
  const graded = /\bbewertet\b|\bgraded\b/.test(t) && !/nicht bewertet|not graded/.test(t);
  if (/zur bewertung abgegeben|abgegeben|submitted for grading/.test(t) && !/nicht abgegeben|keine abgabe|no submission/.test(t)) return { s: 'done', graded };
  if (/entwurf|draft/.test(t)) return { s: 'progress', graded };
  return { s: graded ? 'done' : 'open', graded };
}

function parseGradingPage(html) {
  const doc = parseDoc(html);
  doc.querySelectorAll('.userinitials, .userpicture, [class*="initials"]').forEach(n => n.remove());
  const table = [...doc.querySelectorAll('table')].find(t =>
    [...t.querySelectorAll('thead th')].some(th => /status/i.test(th.textContent)));
  const rows = {};
  let maxPage = 0;
  doc.querySelectorAll('.pagination a[href*="page="], .paging a[href*="page="]').forEach(a => {
    const m = /[?&]page=(\d+)/.exec(a.getAttribute('href') || '');
    if (m) maxPage = Math.max(maxPage, +m[1]);
  });
  if (!table) return { rows, maxPage, found: false };

  const ths = [...table.querySelectorAll('thead th')];
  const col = (cls, re) => {
    let i = ths.findIndex(th => th.classList.contains(cls));
    if (i < 0) i = ths.findIndex(th => re.test(clean(th.textContent)));
    return i;
  };
  const cName = col('fullname', /vorname|nachname|^name/i);
  const cStatus = col('status', /^status/i);
  const cGrade = col('grade', /^bewertung$|^grade$/i);
  const cTime = col('timesubmitted', /zuletzt geändert \(abgabe\)|abgabe.*geändert|last modified \(submission\)/i);
  const cFile = col('assignsubmission_file', /dateiabgabe|file submissions/i);
  const cText = col('assignsubmission_onlinetext', /texteingabe|online.?text/i);

  table.querySelectorAll('tbody tr').forEach(tr => {
    if (tr.classList.contains('emptyrow')) return;
    const tds = [...tr.children].filter(x => x.tagName === 'TD' || x.tagName === 'TH');
    const nameCell = tds[cName];
    if (!nameCell) return;
    const link = nameCell.querySelector('a[href*="/user/view.php"], a[href*="/user/profile.php"]');
    const name = clean(link ? link.textContent : nameCell.textContent);
    if (!name) return;
    const uidM = link ? /[?&]id=(\d+)/.exec(link.getAttribute('href') || '') : null;
    const st = assignStatus(cellText(tds[cStatus]));
    const gradeText = cellText(tds[cGrade]);
    const gm = /(-?\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)/.exec(gradeText);
    const files = cFile >= 0 && tds[cFile]
      ? [...tds[cFile].querySelectorAll('a[href*="/pluginfile.php/"]')].map(a => ({
          n: clean(a.textContent) || 'Datei',
          u: absUrl(a.getAttribute('href') || '').replace(/[?&]forcedownload=1/, '')
        })).filter((f, i, arr) => f.u && arr.findIndex(x => x.u === f.u) === i)
      : [];
    const txt = cText >= 0 && tds[cText] ? cellText(tds[cText]).replace(/^-$/, '').length > 0 : false;
    rows[name] = {
      s: st.s,
      g: st.graded && gm ? parseFloat(gm[1].replace(',', '.')) : null,
      max: gm ? parseFloat(gm[2].replace(',', '.')) : null,
      graded: st.graded,
      sub: cTime >= 0 && tds[cTime] ? cellText(tds[cTime]).replace(/^-$/, '') : '',
      files, txt,
      uid: uidM ? uidM[1] : ''
    };
  });
  return { rows, maxPage, found: true };
}

async function fetchAssign(cmid) {
  const first = await getHtml(gradingUrl(cmid));
  const p0 = parseGradingPage(first.text);
  if (!p0.found) {
    // Noch keine Einreichungen: Moodle zeigt dann gar keine Tabelle. Das ist normal, kein Fehler.
    if (/\/mod\/assign\//.test(first.url || '') || /mod-assign|path-mod-assign/.test(first.text)) return { max: null, students: {} };
    throw new FetchError('error', `Abgabenliste nicht gefunden – ${pageInfo(first)}.`);
  }
  const rows = { ...p0.rows };
  const more = Array.from({ length: Math.min(p0.maxPage, 20) }, (_, i) => i + 1);
  (await Promise.all(more.map(p => getHtml(gradingUrl(cmid, p)))))
    .forEach(r => Object.assign(rows, parseGradingPage(r.text).rows));
  let max = null;
  Object.values(rows).forEach(r => { if (r.max) max = r.max; });
  return { max, students: rows };
}

// Text mit Absätzen/Zeilenumbrüchen aus einem Element (auch in einem per DOMParser erzeugten Dokument)
function blockText(el) {
  const c = el.cloneNode(true);
  c.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
  c.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote').forEach(b => b.append('\n'));
  return (c.textContent || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Texteingabe einer Person live holen (wird nicht gespeichert)
async function fetchOnlineText(cmid, uid, name) {
  for (let p = 0; p <= 20; p++) {
    const r = await getHtml(gradingUrl(cmid, p || 0), true);
    const doc = parseDoc(r.text);
    doc.querySelectorAll('.userinitials, .userpicture, [class*="initials"]').forEach(n => n.remove());
    const table = [...doc.querySelectorAll('table')].find(t => [...t.querySelectorAll('thead th')].some(th => /status/i.test(th.textContent)));
    if (!table) break;
    const ths = [...table.querySelectorAll('thead th')];
    let cText = ths.findIndex(th => th.classList.contains('assignsubmission_onlinetext'));
    if (cText < 0) cText = ths.findIndex(th => /texteingabe|online.?text/i.test(th.textContent));
    for (const tr of table.querySelectorAll('tbody tr')) {
      const link = tr.querySelector('a[href*="/user/view.php"], a[href*="/user/profile.php"]');
      const hit = uid ? link && new RegExp(`[?&]id=${uid}(\\D|$)`).test(link.getAttribute('href') || '') : link && clean(link.textContent) === name;
      if (hit) {
        const td = [...tr.children][cText];
        if (!td) return '';
        // 1) Moodle kürzt den Text in der Tabelle; der Link „Mehr …“ führt zur Volltext-Seite
        const more = [...td.querySelectorAll('a[href]')].find(a => /viewpluginassignsubmission/.test(a.getAttribute('href') || ''));
        let full = '';
        if (more) {
          try {
            const fr = await getHtml(absUrl(more.getAttribute('href')), true);
            const fd = parseDoc(fr.text);
            const main = fd.querySelector('#region-main, [role="main"], main') || fd.body;
            main.querySelectorAll('script, style, form, button, nav, .singlebutton, .breadcrumb, .page-header-headings, h1, h2').forEach(n => n.remove());
            full = blockText(main);
          } catch (e) { /* Fallback unten */ }
        }
        // 2) sonst: längster Text in der Zelle (auch versteckter Volltext)
        if (!full) {
          const c = td.cloneNode(true);
          c.querySelectorAll('a[href*="viewpluginassignsubmission"], script, style').forEach(n => n.remove());
          const parts = [blockText(c), ...[...c.querySelectorAll('*')].map(blockText)];
          full = parts.sort((a, b) => b.length - a.length)[0] || '';
        }
        return full.trim();
      }
    }
    const more = parseGradingPage(r.text).maxPage;
    if (p >= more) break;
    await pause(500);
  }
  return '';
}

/* ---------- Bewertungsexport (H5P, Lernpakete) ----------
   Holt grade/export/txt wie ein Klick auf „Herunterladen“: Formular laden,
   alle Bewertungsaspekte anhaken, absenden, CSV lesen. Nur Punkte, keine Inhalte. */
const GB_TYPES = [
  [/^(interaktiver inhalt|h5p)/i, 'h5p'],
  [/^(lernpaket|scorm)/i, 'scorm']
];

function buildExportForm(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const form = [...doc.querySelectorAll('form')].find(f => f.querySelector('[name^="itemids"]'));
  if (!form) return null;
  const body = new URLSearchParams();
  const itemNames = {};
  form.querySelectorAll('input, select, textarea').forEach(el => {
    const name = el.getAttribute('name');
    if (!name) return;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (el.tagName === 'SELECT') {
      const opt = el.querySelector('option[selected]') || el.querySelector('option');
      if (opt) body.append(name, opt.getAttribute('value') ?? opt.textContent);
      return;
    }
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'file') return;
    if (/^itemids\[/.test(name)) {
      if (type === 'checkbox') {
        body.set(name, '1');            // alle Bewertungsaspekte exportieren
        const lab = el.id && doc.querySelector(`label[for="${el.id}"]`);
        const id = /\[(\d+)\]/.exec(name);
        if (lab && id) itemNames[clean(lab.textContent)] = id[1];
      } else if (!body.has(name)) body.set(name, el.getAttribute('value') || '0');
      return;
    }
    if (type === 'checkbox' || type === 'radio') {
      if (el.hasAttribute('checked')) body.set(name, el.getAttribute('value') || '1');
      else if (type === 'checkbox' && !body.has(name)) { /* advcheckbox: Hidden-Feld davor liefert 0 */ }
      return;
    }
    body.set(name, el.getAttribute('value') || el.textContent || '');
  });
  body.set('separator', 'comma');
  body.set('export_feedback', '0');
  const submit = form.querySelector('input[type=submit][name], button[type=submit][name]');
  if (submit) body.set(submit.getAttribute('name'), submit.getAttribute('value') || '1');
  const action = absUrl(form.getAttribute('action') || '/grade/export/txt/index.php');
  return { action, body: body.toString(), itemNames };
}

function parseGradebookCSV(text, itemNames) {
  const rows = MebisCSV.parseCSV(text);
  if (!rows.length) return [];
  const h = rows[0].map(x => clean(String(x).replace(/\u00a0/g, ' ')));
  const cVor = h.findIndex(x => /^vorname$|^first\s*name$/i.test(x));
  const cNach = h.findIndex(x => /^nachname$|^(last|sur)\s*name$/i.test(x));
  const items = [];
  h.forEach((head, i) => {
    const m = /^([^:]+):\s*(.+?)\s*\((punkte|real|prozent|percentage|buchstabe|letter)\)$/i.exec(head);
    if (!m) return;
    const t = GB_TYPES.find(([re]) => re.test(m[1].trim()));
    if (!t) return; // Tests, Aufgaben, Kurs gesamt … kommen aus eigenen Quellen
    const name = m[2].trim();
    const itemid = itemNames[name] || Object.entries(itemNames).find(([k]) => k.endsWith(name))?.[1] || '';
    items.push({ type: t[1], name, col: i, itemid });
  });
  const prefixes = [...new Set(h.map(x => (/^([^:]{2,40}):/.exec(x) || [])[1]).filter(Boolean))];
  const info = `Export gelesen: ${h.length} Spalten, ${items.length} H5P/Lernpaket-Spalten erkannt. Gefundene Spaltentypen: ${prefixes.join(', ') || 'keine'}.`;
  const list = items.map(it => {
    const students = {};
    rows.slice(1).forEach(r => {
      const nach = clean(r[cNach]), vor = clean(r[cVor]);
      if (!nach && !vor) return;
      const raw = clean(r[it.col]);
      const g = MebisCSV.num(raw);
      students[vor ? `${nach}, ${vor}` : nach] = g === null ? { s: 'open', g: null } : { s: 'done', g };
    });
    return { type: it.type, cmid: '', itemid: it.itemid, name: it.name, result: { max: null, students } };
  });
  return { list, info };
}

async function fetchGradebook(courseId) {
  const r = await getHtml(`${HOST}/grade/export/txt/index.php?id=${courseId}`);
  const form = buildExportForm(r.text);
  if (!form) throw new FetchError('error', `Bewertungsexport nicht gefunden – ${pageInfo(r)}.`);
  const res = await queued(() => postForm(form.action, form.body));
  if (isLogin(res)) { stopRun(); throw loginError(); }
  const first = res.text.replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
  if (!/vorname|nachname|first name|last name/i.test(first)) {
    throw new FetchError('error', `Bewertungsexport lieferte keine CSV – ${pageInfo(res)}.`);
  }
  return parseGradebookCSV(res.text, form.itemNames);
}

/* ---------- Bewertungsübersicht (grade/report/grader) ----------
   Liest die Tabelle der Bewertungsübersicht: Spaltenköpfe verlinken auf die
   Aktivität (mod/h5pactivity, mod/hvp, mod/scorm), Zellen enthalten die Punkte. */
const GR_MODS = { h5pactivity: 'h5p', hvp: 'h5p', scorm: 'scorm' };

// Punktzahl aus einer Tabellenzelle: .gradevalue, Eingabefeld oder erste Dezimalzahl
function cellGrade(td) {
  const inp = td.querySelector('input[type=text], input:not([type])');
  if (inp && inp.getAttribute('value') !== null) return MebisCSV.num(inp.getAttribute('value'));
  const raw = clean((td.querySelector('.gradevalue') || td).textContent);
  const m = /(^|\s)(-?\d+(?:[.,]\d+)?)(\s|$|%)/.exec(raw);
  return m ? MebisCSV.num(m[2]) : null;
}

// Einzelansicht eines Bewertungsaspekts: Spalten „Vollständiger Name“, „Bewertung“, „Bereich“
function parseSingleView(html) {
  const doc = parseDoc(html);
  doc.querySelectorAll('.userinitials, .userpicture, [class*="initials"], img').forEach(n => n.remove());
  const table = [...doc.querySelectorAll('table')].find(t => [...t.querySelectorAll('th')].some(th => /^(bewertung|grade)$/i.test(clean(th.textContent))));
  if (!table) return null;
  const heads = [...(table.querySelector('thead tr') || table.querySelector('tr')).children].map(x => clean(x.textContent));
  const cG = heads.findIndex(x => /^(bewertung|grade)$/i.test(x));
  const cR = heads.findIndex(x => /^(bereich|range)$/i.test(x));
  const students = {};
  let max = null;
  table.querySelectorAll('tbody tr, tr').forEach(tr => {
    const ul = tr.querySelector('a[href*="/user/view.php"], a[href*="/user/profile.php"]');
    if (!ul) return;
    const name = clean(ul.textContent);
    const cells = [...tr.children];
    const g = cells[cG] ? cellGrade(cells[cG]) : null;
    if (cR >= 0 && cells[cR] && max === null) {
      const m = /[-–]\s*(\d+(?:[.,]\d+)?)\s*$/.exec(clean(cells[cR].textContent));
      if (m) max = MebisCSV.num(m[1]);
    }
    students[name] = g === null ? { s: 'open', g: null } : { s: 'done', g };
  });
  return { students, max };
}

function parseGrader(html) {
  const doc = parseDoc(html);
  doc.querySelectorAll('.userinitials, .userpicture, [class*="initials"], img').forEach(n => n.remove());
  const items = {};          // itemid|col → {type, cmid, name, itemid}
  let headerRow = null;
  doc.querySelectorAll('tr').forEach(tr => {
    const links = tr.querySelectorAll('a[href*="/mod/"]');
    let hit = false;
    links.forEach(a => {
      const m = /\/mod\/(h5pactivity|hvp|scorm)\/[a-z_]+\.php\?(?:[^"']*&)?id=(\d+)/.exec(a.getAttribute('href') || '');
      if (!m) return;
      const cell = a.closest('th, td');
      if (!cell) return;
      hit = true;
      let itemid = cell.getAttribute('data-itemid') || '';
      if (!itemid) {
        const sv = cell.querySelector('a[href*="itemid="]');
        const mm = sv && /[?&]itemid=(\d+)/.exec(sv.getAttribute('href') || '');
        if (mm) itemid = mm[1];
      }
      const col = [...tr.children].indexOf(cell);
      const key = itemid ? 'i' + itemid : 'c' + col;
      if (!items[key]) items[key] = { type: GR_MODS[m[1]], cmid: m[2], name: clean(a.textContent) || `${m[1]} ${m[2]}`, itemid, col };
    });
    if (hit && !headerRow) headerRow = tr;
  });
  const keys = Object.keys(items);
  const students = {};       // name → {key: {s, g}}
  if (keys.length) {
    doc.querySelectorAll('tr').forEach(tr => {
      const ul = tr.querySelector('a[href*="/user/view.php"], a[href*="/user/profile.php"]');
      if (!ul || tr === headerRow) return;
      const name = clean(ul.textContent);
      if (!name) return;
      const cells = [...tr.children];
      const rec = {};
      keys.forEach(k => {
        const it = items[k];
        let td = null;
        if (it.itemid) {
          td = tr.querySelector(`td[data-itemid="${it.itemid}"], th[data-itemid="${it.itemid}"]`) ||
            cells.find(c => new RegExp(`^u\\d+i${it.itemid}$`).test(c.id || '') || c.classList.contains('i' + it.itemid));
        }
        const g = td ? cellGrade(td) : null;
        rec[k] = g === null ? { s: 'open', g: null } : { s: 'done', g };
      });
      students[name] = rec;
    });
  }
  let maxPage = 0;
  doc.querySelectorAll('.pagination a[href*="page="], .paging a[href*="page="]').forEach(a => {
    const m = /[?&]page=(\d+)/.exec(a.getAttribute('href') || '');
    if (m) maxPage = Math.max(maxPage, +m[1]);
  });
  return { items, students, maxPage };
}

async function fetchGrader(courseId, hidden, old) {
  const base = `${HOST}/grade/report/grader/index.php?id=${courseId}`;
  const r = await getHtml(base);
  const first = parseGrader(r.text);
  const students = { ...first.students };
  const more = Array.from({ length: Math.min(first.maxPage, 10) }, (_, i) => i + 1);
  (await Promise.all(more.map(p => getHtml(`${base}&page=${p}`))))
    .forEach(x => Object.assign(students, parseGrader(x.text).students));
  const keys = Object.keys(first.items);
  // Spalten ohne einen einzigen Wert: Punkte aus der Einzelansicht holen
  const single = {};
  let svCount = 0, skipped = 0;
  await Promise.all(keys.map(async k => {
    const it = first.items[k];
    const any = Object.values(students).some(rec => rec[k] && rec[k].s === 'done');
    if (any || !it.itemid) return;
    // Abgewählte Elemente nicht abrufen: letzten bekannten Stand behalten (bzw. leer, wenn nie geholt)
    if (hidden.has(it.name)) {
      const prev = {};
      if (old && old.students) {
        for (const [n, acts] of Object.entries(old.students)) {
          const c = acts[it.name];
          if (c) prev[n] = { s: c.s, g: c.g };
        }
      }
      single[k] = { students: prev, max: old && old.meta && old.meta[it.name] ? old.meta[it.name].max : null };
      skipped++;
      return;
    }
    try {
      const r2 = await getHtml(`${HOST}/grade/report/singleview/index.php?id=${courseId}&item=grade&itemid=${it.itemid}`);
      const sv = parseSingleView(r2.text);
      if (sv) { single[k] = sv; svCount++; }
    } catch (e) { if (e.state === 'login') throw e; }
  }));
  const info = `Bewertungsübersicht gelesen: ${keys.length} H5P/Lernpaket-Spalten, ${Object.keys(students).length} SuS; ${svCount} Spalte(n) aus der Einzelansicht ergänzt, ${skipped} abgewählte übersprungen.`;
  if (!keys.length && !/user-grades|gradereport/i.test(r.text)) {
    throw new FetchError('error', `Bewertungsübersicht nicht erkannt – ${pageInfo(r)}.`);
  }
  const list = keys.map(k => {
    const it = first.items[k];
    if (single[k]) return { type: it.type, cmid: it.cmid, itemid: it.itemid, name: it.name, result: { max: single[k].max, students: single[k].students } };
    const st = {};
    for (const [name, rec] of Object.entries(students)) st[name] = rec[k] || { s: 'open', g: null };
    return { type: it.type, cmid: it.cmid, itemid: it.itemid, name: it.name, result: { max: null, students: st } };
  });
  return { list, info };
}

/* ---------- Gruppen (group/overview.php) ---------- */
function extractGroups(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // Bedienhilfen-Texte und Profilbild-Initialen ("AM") entfernen, sonst klebt "AMAnna Muster" zusammen
  doc.querySelectorAll('.accesshide, .sr-only, .visually-hidden, .userinitials, .userpicture, img, [class*="initials"]').forEach(n => n.remove());
  const groups = {};
  doc.querySelectorAll('table tr').forEach(tr => {
    const cells = tr.querySelectorAll('td');
    if (cells.length < 2) return;
    const members = [...tr.querySelectorAll('a[href*="/user/view.php"], a[href*="/user/profile.php"]')]
      .map(a => clean(a.textContent)).filter(Boolean);
    if (!members.length) return;
    let gname = '';
    const w = doc.createTreeWalker(cells[0], NodeFilter.SHOW_TEXT);
    while (w.nextNode()) { const t = clean(w.currentNode.nodeValue); if (t) { gname = t; break; } }
    if (!gname) {
      const h = tr.closest('table') && tr.closest('table').previousElementSibling;
      gname = h ? clean(h.textContent) : 'Ohne Gruppe';
    }
    groups[gname] = [...new Set([...(groups[gname] || []), ...members])];
  });
  return groups;
}

async function fetchGroups(courseId, direct) {
  const r = await getHtml(`${HOST}/group/overview.php?id=${courseId}`, direct);
  const g = extractGroups(r.text);
  if (!Object.keys(g).length) throw new FetchError('error', `Keine Gruppen gefunden – ${pageInfo(r)}.`);
  return g;
}

/* ---------- Logbuch (Datenbank-Aktivität mod/data) ----------
   Name und Antworten kommen aus derselben Zeile der Listenansicht. Dafür muss dort die
   Vorlage aus „Einstellungen → Erweitert“ eingetragen sein; andere Vorlagen werden nicht erraten.
   Nichts davon wird gespeichert: Das Ergebnis geht nur an den geöffneten Dashboard-Tab. */
const MONTHS = ['jan', 'feb', 'mär|mar', 'apr', 'mai|may', 'jun', 'jul', 'aug', 'sep', 'okt|oct', 'nov', 'dez|dec'].map(m => new RegExp('^(' + m + ')', 'i'));
function parseDate(v) {
  const t = clean(v);
  if (/^\d{9,11}$/.test(t)) return +t * 1000;
  const h = /(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i.exec(t);
  let H = h ? +h[1] : 12;
  if (h && h[3]) H = H % 12 + (/pm/i.test(h[3]) ? 12 : 0);
  const M = h ? +h[2] : 0;
  let m = /(\d{1,2})\.?\s+([A-Za-zäÄ]{3,})\.?,?\s+(\d{4})/.exec(t);
  if (m) { const k = MONTHS.findIndex(r => r.test(m[2])); if (k >= 0) return new Date(+m[3], k, +m[1], H, M).getTime(); }
  m = /(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})\b/.exec(t);
  if (m) return new Date(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[2] - 1, +m[1], H, M).getTime();
  m = /(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], H, M).getTime() : 0;
}

function htmlToText(v) {
  if (!/<[a-z!/][^>]*>|&[a-z#0-9]+;/i.test(v)) return String(v).trim();
  const d = parseDoc(v);
  d.querySelectorAll('script, style').forEach(n => n.remove());
  return blockText(d.body);
}

// Auswahlmöglichkeiten in der Reihenfolge der Eingabemaske: {Feld-ID: {kind, options}}
function parseEntryForm(html) {
  const out = {};
  parseDoc(html).querySelectorAll('[name^="field_"]').forEach(el => {
    const m = /^field_(\d+)/.exec(el.getAttribute('name'));
    if (!m) return;
    const f = out[m[1]] = out[m[1]] || { kind: '', options: [] };
    const box = el.closest('[title]');
    if (box && !f.desc) f.desc = clean(box.getAttribute('title')).slice(0, 200);
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (/_(day|month|year)$/.test(el.getAttribute('name'))) f.kind = 'date';
    else if (el.tagName === 'SELECT') {
      f.kind = 'choice';
      el.querySelectorAll('option').forEach(o => { const v = o.getAttribute('value') ?? o.textContent; if (v) f.options.push(clean(v)); });
    } else if (type === 'radio' || type === 'checkbox') {
      f.kind = 'choice';
      const v = clean(el.getAttribute('value'));
      if (v && !f.options.includes(v)) f.options.push(v);
    } else if (el.tagName === 'TEXTAREA') f.kind = 'area';
  });
  return out;
}

// Datenbanken (mögliche Logbücher) eines Kurses: [{cmid, name}]
async function fetchDatabases(courseId, direct) {
  const r = await getHtml(`${HOST}/course/overview.php?id=${courseId}&expand[]=data`, direct);
  const found = new Map();
  parseDoc(r.text).querySelectorAll('a[href*="/mod/data/view.php"]').forEach(a => {
    const m = /[?&]id=(\d+)/.exec(a.getAttribute('href') || '');
    const name = clean(a.textContent);
    if (m && name && (!found.has(m[1]) || !BUTTON_WORDS.test(name))) found.set(m[1], name);
  });
  return [...found].map(([cmid, name]) => ({ cmid, name: BUTTON_WORDS.test(name) ? 'Datenbank ' + cmid : name }));
}

// Welches Feld steht in welcher Zelle? Wird aus der Listenvorlage selbst abgelesen.
// Ergebnis: Liste je Zelle mit 'user', 'added', Feldname (klein) oder '' – null, wenn die Vorlage nicht passt
function readRowTemplate(tpl) {
  const table = /^\s*<tr/i.test(tpl);
  const row = parseDoc(table ? `<table><tbody>${tpl}</tbody></table>` : tpl).querySelector('.lb-row');
  if (!row || row.classList.contains('lb-card')) return null;
  const cells = [...row.children].map(c => {
    const t = c.textContent;
    if (/##user##/i.test(t)) return 'user';
    if (/##timeadded##/i.test(t)) return 'added';
    const m = /\[\[(.+?)\]\]/.exec(t);
    return m ? clean(m[1]).toLowerCase() : '';
  });
  return cells.includes('user') ? cells : null;
}

// Einträge aus der Listenansicht. Name und Antworten stammen aus derselben Zeile,
// es muss also nichts nachträglich zugeordnet werden.
function parseRows(html, cells, fields) {
  const doc = parseDoc(html);
  const out = [];
  doc.querySelectorAll('.lb-row').forEach(row => {
    const kids = [...row.children];
    if (kids.length !== cells.length) throw new Error('Die Listenansicht ist anders aufgebaut als ihre Vorlage. Bitte die Vorlagen neu übernehmen (Logbuch → Einstellungen → Erweitert).');
    const e = { name: '', uid: '', added: 0, rid: 0, v: fields.map(() => '') };
    cells.forEach((c, i) => {
      if (c === 'user') {
        kids[i].querySelectorAll('.userinitials, [class*="initials"], img').forEach(n => n.remove());
        const a = kids[i].querySelector('a[href*="/user/"]');
        e.name = clean(kids[i].textContent) || 'ohne Namen';
        e.uid = a ? (/[?&]id=(\d+)/.exec(a.getAttribute('href')) || [])[1] || '' : '';
      } else if (c === 'added') e.added = parseDate(kids[i].textContent);
      else {
        const k = fields.findIndex(f => f.name.toLowerCase() === c);
        if (k >= 0) {
          const t = blockText(kids[i]);
          e.v[k] = fields[k].kind === 'choice' ? t.split('\n').map(clean).filter(Boolean).join('##') : t;
        }
      }
    });
    const m = /[?&]rid=(\d+)/.exec((row.querySelector('a[href*="rid="]') || row).getAttribute('href') || '');
    e.rid = m ? +m[1] : 0;
    out.push(e);
  });
  return out;
}

const LOG_PAGE = 500;
// Eine Seite Einträge, neueste zuerst. page 0 = die neuesten 500
async function fetchRows(ctx, page) {
  const { base, d, cells, fields, prefs } = ctx;
  const url = (per, sort, order, group, pg) => `${base}view.php?d=${d}&mode=list&filter=1&advanced=0&search=&perpage=${per}&sort=${sort}&order=${order}&group=${group}` + (pg ? `&page=${pg}` : '');
  try {
    return parseRows((await getHtml(url(LOG_PAGE, 0, 'DESC', 0, page), true)).text, cells, fields);
  } finally {
    // Mebis merkt sich Seitengröße, Sortierung und Gruppe: wieder zurückstellen
    await getHtml(url(prefs.perpage, prefs.sort, prefs.order, prefs.group), true).catch(() => {});
  }
}

function datesOf(entries, fields) {
  const dates = {};
  const idx = fields.map((f, i) => f.kind === 'date' || /datum|\btag\b/i.test(f.name) ? i : -1).filter(i => i >= 0);
  entries.forEach(e => idx.forEach(i => { const x = e.v[i]; if (x && x.length < 60 && !dates[x]) { const t = parseDate(x); if (t) dates[x] = t; } }));
  return dates;
}

// Weitere (ältere) Seite eines schon geöffneten Logbuchs
const logCtx = {};
async function fetchLogbookPage(cmid, page) {
  if (!logCtx[cmid]) await fetchLogbook(cmid, true);
  const ctx = logCtx[cmid];
  if (!ctx) throw new Error('Das Logbuch konnte nicht weiter geladen werden.');
  const entries = await fetchRows(ctx, page);
  return { entries, dates: datesOf(entries, ctx.fields), more: entries.length >= LOG_PAGE };
}
// Anzahl aller Einträge laut Export (zur Kontrolle, ob beim Blättern etwas fehlt)
async function countLogbook(cmid) {
  const ctx = logCtx[cmid];
  if (!ctx) return { total: 0 };
  const er = await getHtml(`${ctx.base}export.php?d=${ctx.d}&group=0`, true);
  const form = [...parseDoc(er.text).querySelectorAll('form')].find(f => f.querySelector('input[type="checkbox"][name^="field_"]'));
  const total = form ? (await fetchExport(ctx.base, ctx.d, form, {})).entries.length : 0;
  await getHtml(`${ctx.base}view.php?d=${ctx.d}&group=${ctx.prefs.group}`, true).catch(() => {});
  return { total };
}

async function fetchLogbook(cmid, onlyContext) {
  if (!cmid) throw new Error('Kein Logbuch angegeben.');
  const base = `${HOST}/mod/data/`;
  const r = await getHtml(`${base}view.php?id=${cmid}`, true);
  const doc = parseDoc(r.text);
  const link = /\/mod\/data\/[a-z]+\.php\?(?:[^"'\s<>]*?(?:&amp;|&))?d=(\d+)/.exec(r.text);
  const inp = doc.querySelector('form input[name="d"]');
  const d = link ? link[1] : inp && inp.getAttribute('value');
  if (!d) throw new Error(`Das ist keine Datenbank oder du hast dort keine Lehrkraftrechte – ${pageInfo(r)}.`);
  const h1 = doc.querySelector('.page-header-headings h1, .page-header-headings h2, h1');
  const title = h1 ? clean(h1.textContent) : 'Logbuch';
  const course = /\bcourse-(\d+)\b/.exec(doc.body.getAttribute('class') || '') || /\/course\/view\.php\?id=(\d+)/.exec(r.text);

  const er = await getHtml(`${base}export.php?d=${d}&group=0`, true);
  const form = [...parseDoc(er.text).querySelectorAll('form')].find(f => f.querySelector('input[type="checkbox"][name^="field_"]'));
  if (!form) throw new Error(`Der Export der Datenbank ist nicht verfügbar. Dafür brauchst du Lehrkraftrechte im Kurs – ${pageInfo(er)}.`);
  const [formInfo, groups, tpl] = await Promise.all([
    getHtml(`${base}edit.php?d=${d}`, true).then(x => parseEntryForm(x.text)).catch(() => ({})),
    course ? fetchGroups(course[1], true).catch(() => ({})) : {},
    getHtml(`${base}templates.php?d=${d}&mode=listtemplate`, true)
      .then(x => (parseDoc(x.text).querySelector('textarea[name="listtemplate"]') || {}).textContent || '').catch(() => '')
  ]);

  const cells = readRowTemplate(tpl);
  if (!cells) return { title, groups, noNames: true, ...await fetchExport(base, d, form, formInfo) };

  // Felder (Nummer und Name) stehen im Exportformular: „Konz (Einfachauswahl (Radio Buttons))“
  const fields = [];
  form.querySelectorAll('input[type="checkbox"][name^="field_"]').forEach(el => {
    const id = el.getAttribute('name').slice(6);
    const label = clean((el.closest('label') || form.querySelector(`label[for="${el.getAttribute('id')}"]`) || el.parentElement).textContent);
    const name = cells.filter(c => c && label.toLowerCase().startsWith(c + ' (')).sort((x, y) => y.length - x.length)[0];
    if (name) fields.push({ name: label.slice(0, name.length), id, kind: '', options: [], desc: '', ...(formInfo[id] || {}) });
  });
  if (!fields.length) return { title, groups, noNames: true, ...await fetchExport(base, d, form, formInfo) };

  const cur = (n, def) => { const o = doc.querySelector(`select[name="${n}"] option[selected]`); return o ? o.getAttribute('value') : def; };
  logCtx[cmid] = { base, d, cells, fields, prefs: { perpage: cur('perpage', 10), sort: cur('sort', 0), order: cur('order', 'ASC'), group: cur('group', 0) } };
  if (onlyContext) return null;
  return { title, groups, fields, ...await fetchLogbookPage(cmid, 0) };
}

// Export ohne Namen: dient nur dazu, die Felder kennenzulernen und passende Vorlagen zu erzeugen
async function fetchExport(base, d, form, formInfo) {
  const body = new URLSearchParams(), ids = [];
  form.querySelectorAll('input').forEach(el => {
    const name = el.getAttribute('name'), type = (el.getAttribute('type') || '').toLowerCase();
    if (!name || type === 'submit' || type === 'button' || type === 'radio') return;
    if (type === 'checkbox') {
      const f = /^field_(\d+)$/.exec(name);
      if (f) ids.push(f[1]);
      body.set(name, f || name === 'exporttime' ? '1' : '0');   // keine Nutzerdaten, keine Dateien
    } else body.set(name, el.getAttribute('value') || '');
  });
  body.set('exporttype', 'csv');
  body.set('delimiter_name', 'comma');
  body.set('submitbutton', '1');
  const res = await postForm(`${base}export.php?d=${d}`, body.toString());
  if (/^\s*</.test(res.text)) {
    if (isLogin(res)) throw loginError();
    throw new Error(`Der Export lieferte keine Tabelle – ${pageInfo(res)}.`);
  }
  if (/^PK/.test(res.text)) throw new Error('Der Export kam als ZIP-Datei und kann nicht gelesen werden.');
  return parseLogbookCSV(res.text, ids, formInfo);
}

function parseLogbookCSV(text, ids, formInfo) {
  const rows = MebisCSV.parseCSV(text, ',');
  const head = (rows[0] || []).map(clean);
  const n = Math.min(ids.length, head.length);
  // Hinter den Feldern stehen „Zeit erstellt“ und „Zuletzt geändert“
  let cAdd = head.findIndex((h, i) => i >= n && /erstellt|hinzugef|eingetragen|angelegt|added|created/i.test(h));
  if (cAdd < 0) cAdd = n;
  const fields = ids.slice(0, n).map((id, i) => ({ name: head[i], id, kind: '', options: [], desc: '', ...(formInfo[id] || {}) }));
  const dates = {};
  const entries = rows.slice(1).map(r => {
    const v = fields.map((f, i) => htmlToText(r[i] || ''));
    v.forEach((x, i) => { if (x && x.length < 60 && (fields[i].kind === 'date' || /datum|\btag\b/i.test(fields[i].name))) { const t = parseDate(x); if (t) dates[x] = t; } });
    return { name: 'ohne Namen', added: parseDate(r[cAdd] || ''), v };
  });
  return { fields, entries, dates };
}

/* ---------- Zusammenführen ---------- */
// "Muster, Anna" und "Anna Muster" sollen dieselbe Person sein
const normName = n => String(n || '').toLowerCase().replace(/[,.]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');

function merge(old, results, now) {
  const firstTime = !old;
  const students = {};
  const byNorm = {};
  const keyFor = raw => {
    const k = normName(raw);
    if (!byNorm[k]) { byNorm[k] = raw; students[raw] = students[raw] || {}; }
    return byNorm[k];
  };
  // Tests zuerst, damit die Schreibweise "Nachname, Vorname" führt
  const rank = { quiz: 0, assign: 1, h5p: 2, scorm: 3 };
  results.sort((a, b) => (rank[a.type] ?? 9) - (rank[b.type] ?? 9));
  const activities = [];
  const meta = {};
  results.forEach(q => {
    let name = q.name, k = 2;
    while (activities.includes(name)) name = `${q.name} (${k++})`;
    activities.push(name);
    meta[name] = { type: q.type, cmid: q.cmid, itemid: q.itemid || '', max: q.result.max };
    for (const [raw, c] of Object.entries(q.result.students)) {
      const stud = keyFor(raw);
      const prev = old && old.students && old.students[stud] && old.students[stud][name];
      const since = prev && prev.s === c.s ? prev.since : (firstTime ? 0 : now);
      students[stud][name] = q.type === 'quiz'
        ? { s: c.s, since, g: c.g, n: c.n, ab: c.abandoned, pe: c.pending, fin: c.fin, beg: c.beg }
        : q.type === 'assign'
          ? { s: c.s, since, g: c.g, gr: c.graded, sub: c.sub, files: c.files, txt: c.txt, uid: c.uid }
          : { s: c.s, since, g: c.g };
    }
  });
  // Aktivitäten in alter Reihenfolge belassen, neue hinten anhängen
  if (old && old.activities) {
    const order = old.activities.filter(a => activities.includes(a));
    activities.forEach(a => { if (!order.includes(a)) order.push(a); });
    return { activities: order, meta, students };
  }
  return { activities, meta, students };
}

// Letzten gespeicherten Stand einer Aktivität in das Format eines frischen Abrufs bringen
function fromOld(old, it) {
  if (!old || !old.meta) return null;
  const name = Object.keys(old.meta).find(n => old.meta[n].type === it.type && String(old.meta[n].cmid) === String(it.cmid));
  if (!name) return null;
  const students = {};
  for (const [n, acts] of Object.entries(old.students || {})) {
    const c = acts[name];
    if (c) students[n] = { ...c, abandoned: c.ab, pending: c.pe, graded: c.gr };
  }
  return { name, result: { max: old.meta[name].max, students } };
}

async function refreshCourse(c, old, now, hidden) {
  const errors = [];
  let title = '', gbInfo = '';
  const orLogin = (e, msg) => { if (e.state === 'login') throw e; errors.push(msg); };

  const testsAndTasks = async () => {
    let items = [];
    try { ({ items, title } = await discoverActivities(c.id)); }
    catch (e) { orLogin(e, e.message); }
    const res = await Promise.all(items.map(async it => {
      const prev = fromOld(old, it);
      // Abgewählte Aktivitäten nicht abrufen: letzten bekannten Stand behalten
      if (prev && hidden.has(prev.name)) return { ...it, result: prev.result };
      try { return { ...it, result: it.type === 'quiz' ? await fetchQuiz(it.cmid) : await fetchAssign(it.cmid) }; }
      catch (e) {
        orLogin(e, `${it.name}: ${e.message}`);
        return prev ? { ...it, result: prev.result } : null;   // lieber alter Stand als Lücke
      }
    }));
    return res.filter(Boolean);
  };

  // 1. Bewertungsübersicht, 2. Notlösung: Bewertungsexport
  const gradebook = async () => {
    try {
      let gb = await fetchGrader(c.id, hidden, old);
      gbInfo = gb.info;
      if (!gb.list.length) {
        try { gb = await fetchGradebook(c.id); gbInfo += ' Export: ' + gb.info; }
        catch (e2) { if (e2.state === 'login') throw e2; gbInfo += ` Export: ${e2.message}`; }
      }
      return gb.list;
    } catch (e) {
      orLogin(e, `H5P/Lernpakete: ${e.message}`);
      gbInfo = `Fehler: ${e.message}`;
      return [];
    }
  };

  const groupList = async () => {
    try { return await fetchGroups(c.id); }
    catch (e) { orLogin(e, `Gruppenübersicht: ${e.message}`); return (old && old.groups) || {}; }
  };

  const [tt, gb, groups] = await Promise.all([testsAndTasks(), gradebook(), groupList()]);
  const results = [...tt, ...gb];
  if (!results.length) {
    const books = await fetchDatabases(c.id).catch(() => []);
    const err = new FetchError(books.length ? 'logbook' : 'error', books.length
      ? 'Dieser Kurs enthält keine Tests oder Aufgaben, aber ein Logbuch.' : errors[0] || 'Keine Berichte abrufbar.');
    err.books = books;
    throw err;
  }
  return { data: { fetchedAt: now, title, groups, gbInfo, ...merge(old, results, now) }, errors };
}

// Ergebnis eines Kurses speichern: vorher frisch lesen, damit zwischenzeitliche Änderungen
// (Kurs entfernt, Daten gelöscht) nicht überschrieben werden. Immer nacheinander.
let saving = Promise.resolve();
function saveCourse(id, data, status) {
  const job = saving.then(async () => {
    const st = await browser.storage.local.get({ courses: [], data: {}, status: {} });
    if (!st.courses.some(c => String(c.id) === String(id))) return;
    if (data) st.data[id] = data;
    st.status[id] = status;
    await browser.storage.local.set({ data: st.data, status: st.status });
  });
  saving = job.catch(() => {});
  return job;
}

// only = Kurs-ID: nur diesen Kurs aktualisieren
function refreshAll(only) {
  if (running) return only ? running.then(() => refreshAll(only)) : running;
  running = doRefresh(only).finally(() => { running = null; });
  return running;
}

async function doRefresh(only) {
  const st = await browser.storage.local.get({ ...DEFAULTS, hidden: {} });
  const now = Date.now();
  let loginNeeded = false;
  let todo = [...new Map(st.courses.map(c => [String(c.id), c])).values()];
  if (only) todo = todo.filter(c => String(c.id) === String(only));
  Object.assign(queue, { stop: false, max: MAX_PARALLEL, count: 0 });
  Object.assign(prog, { on: true, done: 0, total: todo.length });
  showProgress(true);
  const next = [...todo];
  const worker = async () => {
    while (next.length && !loginNeeded) {
      const c = next.shift();
      try {
        const res = await refreshCourse(c, st.data[c.id], now, new Set(st.hidden[c.id] || []));
        await saveCourse(c.id, res.data, res.errors.length
          ? { state: 'partial', msg: `${res.errors.length} Eintrag/Einträge nicht abrufbar – ${res.errors[0]}`, all: res.errors, at: now }
          : { state: 'ok', at: now });
      } catch (e) {
        if (e.state === 'login') loginNeeded = true;
        await saveCourse(c.id, null, { state: e.state || 'error', msg: String(e.message || e), at: now, ...(e.books && e.books.length ? { books: e.books } : {}) });
      }
      prog.done++;
      showProgress(true);
    }
  };
  try {
    await Promise.all([worker(), worker()]);   // zwei Kurse gleichzeitig
    if (!only) await browser.storage.local.set({ lastRun: now });
    await updateBadge(loginNeeded);
  } finally {
    prog.on = false;
    await browser.storage.local.set({ progress: null });
  }
  return { ok: true, loginNeeded };
}

/* ---------- Symbol, Zeitplan, Ereignisse ---------- */
async function updateBadge(loginNeeded) {
  if (loginNeeded === undefined) {
    const st = await browser.storage.local.get({ status: {} });
    loginNeeded = Object.values(st.status).some(s => s.state === 'login');
  }
  await browser.browserAction.setBadgeText({ text: loginNeeded ? '!' : '' });
  await browser.browserAction.setBadgeBackgroundColor({ color: '#c0392b' });
  await browser.browserAction.setTitle({
    title: loginNeeded ? 'Mebis-Fortschritt: bitte in der Lernplattform einloggen' : 'Mebis-Fortschritt'
  });
}

async function schedule() {
  const { settings } = await browser.storage.local.get({ settings: DEFAULTS.settings });
  await browser.alarms.clear(ALARM);
  if (settings.autoRefresh) {
    const p = Math.max(15, Number(settings.intervalMin) || 120);
    browser.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: p });
  }
}

browser.alarms.onAlarm.addListener(a => { if (a.name === ALARM) refreshAll(); });
browser.runtime.onInstalled.addListener(schedule);
browser.runtime.onStartup.addListener(schedule);

browser.runtime.onMessage.addListener(msg => {
  if (!msg) return;
  if (msg.type === 'mf-refresh') return refreshAll(msg.course ? String(msg.course) : undefined);
  if (msg.type === 'mf-databases') return fetchDatabases(String(msg.course || '').replace(/\D/g, ''), true).then(list => ({ list }), e => ({ error: String(e.message || e) }));
  if (msg.type === 'mf-logpage') return fetchLogbookPage(String(msg.cmid).replace(/\D/g, ''), +msg.page || 0).catch(e => ({ error: String(e.message || e) }));
  if (msg.type === 'mf-logcount') return countLogbook(String(msg.cmid).replace(/\D/g, '')).catch(() => ({ total: 0 }));
  if (msg.type === 'mf-logbook') return fetchLogbook(String(msg.cmid || '').replace(/\D/g, '')).catch(e => ({ error: String(e.message || e) }));
  if (msg.type === 'mf-reschedule') return schedule();
  if (msg.type === 'mf-badge') return updateBadge();
  if (msg.type === 'mf-bin') return fetchBinary(String(msg.url || '')).catch(e => ({ error: String(e.message || e) }));
  if (msg.type === 'mf-text') return fetchOnlineText(msg.cmid, msg.uid, msg.name)
    .then(text => ({ text }))
    .catch(e => ({ error: String(e.message || e) }));
});

// Nach dem Einloggen automatisch nachladen, wenn vorher die Anmeldung fehlte
browser.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.url || !tab.url.startsWith(HOST)) return;
  if (/login|auth/i.test(tab.url)) return;
  const st = await browser.storage.local.get({ status: {} });
  if (Object.values(st.status).some(s => s.state === 'login')) refreshAll();
});

browser.browserAction.onClicked.addListener(() => {
  browser.tabs.create({ url: browser.runtime.getURL('dashboard.html') });
});
