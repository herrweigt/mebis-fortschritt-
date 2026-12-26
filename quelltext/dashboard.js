/* Dashboard: liest nur aus browser.storage.local, sendet nichts ins Netz. */
const DEFAULTS = {
  courses: [], data: {}, status: {}, lastRun: null,
  settings: { intervalMin: 120, autoRefresh: true },
  hidden: {},   // {courseId: [Aktivitätsname, ...]}  ausgeblendete Aktivitäten
  due: {},      // {courseId: {Aktivität: 'YYYY-MM-DD'}}
  talked: {},   // {'courseId|Name': timestamp}
  minScore: {}, // {courseId: {Aktivität: Mindestpunkte}}
  viewed: {},   // {'courseId|Aufgabe|Name': timestamp}  – nur „angesehen“, keine Inhalte
  ui: { layout: 'acts' }, // Kursansicht: 'acts' = Aktivitäten oben, 'table' = SuS-Liste oben
  lastVisit: 0,
  logbooks: [], // [{cmid, label, title, groupName, roles, scores, seen}] – nur Einrichtung, keine Einträge
  progress: null // {done, total, pages, at} während des Aktualisierens
};
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- Ausgabe ----------
   Einziger Weg, HTML in die Seite zu bringen. Texte aus Mebis werden schon beim Zusammenbauen
   mit esc() maskiert; hier werden zusätzlich nur bekannte Elemente und Attribute durchgelassen.
   Links dürfen nur zur Lernplattform führen. */
const SAFE_TAGS = new Set(('a b br button code details div em h1 h2 h3 h4 i img input label li mark ol optgroup option p select small span strong summary ' +
  'table tbody td textarea th thead tr ul svg g path rect circle line polyline text title').split(' '));
const SAFE_ATTR = /^(class|id|title|style|type|value|name|for|rel|target|role|placeholder|checked|selected|disabled|readonly|open|draggable|spellcheck|autocomplete|multiple|colspan|rowspan|rows|cols|min|max|step|alt|viewbox|width|height|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|d|points|fill|stroke|stroke-width|text-anchor|data-[a-z0-9-]+|aria-[a-z]+)$/;
function safeNodes(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.body.querySelectorAll('*').forEach(el => {
    if (!SAFE_TAGS.has(el.localName.toLowerCase())) { el.remove(); return; }
    for (const { name, value } of [...el.attributes]) {
      const ok = name === 'href' ? /^https:\/\/lernplattform\.bycs\.de\//.test(value) : SAFE_ATTR.test(name.toLowerCase());
      if (!ok) el.removeAttribute(name);
    }
  });
  return [...doc.body.childNodes].map(n => document.importNode(n, true));
}
const setHTML = (el, html) => el.replaceChildren(...safeNodes(html));

const fmt = ts => ts ? new Date(ts).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '–';
const fmtDay = ts => ts ? new Date(ts).toLocaleDateString('de-DE') : '';
const collator = new Intl.Collator('de');

let S = null;
let prevVisit = 0;
let view = { q: '', tab: 'overview', course: null, onlyOpen: true, onlyOverdue: false, sort: 'open', pick: false, opts: {}, talkOpen: new Set() };
const TYPE = {
  quiz:   { label: 'Test',      icon: '',    plural: 'Tests' },
  assign: { label: 'Aufgabe',   icon: '✎ ',  plural: 'Aufgaben' },
  h5p:    { label: 'H5P',       icon: '▶ ',  plural: 'H5P-Inhalte' },
  scorm:  { label: 'Lernpaket', icon: '▣ ',  plural: 'Lernpakete' }
};
const TYPE_ORDER = ['quiz', 'assign', 'h5p', 'scorm'];

/* ---------- Daten ---------- */
async function load() {
  S = await browser.storage.local.get(DEFAULTS);
  render();
}
const save = obj => browser.storage.local.set(obj);
const courseBase = c => (S.data[c.id] && S.data[c.id].title) || `Kurs ${c.id}`;
const courseLabel = c => c.label || (courseBase(c) + (c.groupName ? ' · ' + c.groupName : ''));
const ckey = c => `${c.id}|${c.groupName || ''}`;
const curCid = () => String(view.course || '').split('|')[0];
// Namen vergleichbar machen: "Muster, Anna" == "Anna Muster"
const norm = n => String(n || '').toLowerCase().replace(/\(\d+\)$/, '').replace(/[,.]/g, ' ')
  .split(/\s+/).filter(Boolean).sort().join(' ');
function groupFilter(c) {
  if (!c.groupName) return null;
  const d = S.data[c.id];
  const list = (d && d.groups && d.groups[c.groupName]) || [];
  const exact = new Set(list.map(norm));
  const low = list.map(x => String(x).toLowerCase());
  // 1. exakter Abgleich (Reihenfolge egal), 2. alle Namensteile im Gruppeneintrag enthalten
  return { has: n => {
    const k = norm(n);
    if (exact.has(k)) return true;
    const toks = k.split(' ').filter(t => t.length > 1);
    return toks.length > 0 && low.some(m => toks.every(t => m.includes(t)));
  } };
}
const fmtNum = n => n === null || n === undefined ? '' : (Math.round(n * 100) / 100).toLocaleString('de-DE');

// Wirksamer Status: 'done' | 'open' | 'progress' | 'fail' (unter Mindestpunktzahl)
function eff(cid, act, cell) {
  if (!cell) return 'open';
  if (cell.s === 'done') {
    const min = S.minScore[cid] && S.minScore[cid][act];
    if (min !== undefined && min !== '' && cell.g !== null && cell.g !== undefined && cell.g < Number(min)) return 'fail';
    return 'done';
  }
  return cell.s === 'progress' ? 'progress' : (cell.s === 'fail' ? 'fail' : 'open');
}
const typeOf = (cid, act) => ((S.data[cid] && S.data[cid].meta && S.data[cid].meta[act]) || {}).type || 'quiz';
function cellTip(cell, act, cid) {
  if (typeOf(cid, act) === 'assign') {
    if (!cell || cell.s === 'open') return `${act}: keine Abgabe`;
    const max = S.data[cid].meta[act].max;
    const parts = [act, cell.s === 'progress' ? 'Entwurf (nicht abgegeben)' : 'abgegeben'];
    if (cell.sub) parts.push(cell.sub);
    if (cell.files && cell.files.length) parts.push(cell.files.length + ' Datei(en)');
    if (cell.txt) parts.push('Texteingabe');
    parts.push(cell.gr ? `bewertet${typeof cell.g === 'number' ? ': ' + fmtNum(cell.g) + (max ? ' / ' + fmtNum(max) : '') : ''}` : 'noch nicht bewertet');
    if (S.viewed[`${cid}|${act}|${cell.__name || ''}`]) parts.push('angesehen');
    return parts.join(' · ') + ((cell.files && cell.files.length) || cell.txt ? ' – Klick zum Ansehen' : '');
  }
  if (typeOf(cid, act) === 'h5p' || typeOf(cid, act) === 'scorm') {
    if (!cell || cell.s !== 'done') return `${act}: noch nicht bearbeitet bzw. keine Bewertung`;
    const e2 = eff(cid, act, cell);
    return `${act}: ${fmtNum(cell.g)} Punkte${e2 === 'fail' ? ' · unter Mindestpunktzahl' : ''}`;
  }
  if (!cell) return `${act}: kein Versuch`;
  const e = eff(cid, act, cell);
  const max = S.data[cid] && S.data[cid].meta && S.data[cid].meta[act] ? S.data[cid].meta[act].max : null;
  const parts = [act];
  if (e === 'done' || e === 'fail') {
    parts.push(cell.g !== null && cell.g !== undefined ? `${fmtNum(cell.g)}${max ? ' / ' + fmtNum(max) : ''} Punkte` : (cell.pe ? 'Bewertung ausstehend' : 'beendet'));
    if (e === 'fail') parts.push('unter Mindestpunktzahl');
    if (cell.fin) parts.push('beendet ' + cell.fin);
  } else if (e === 'progress') parts.push('in Bearbeitung' + (cell.beg ? ' seit ' + cell.beg : ''));
  else parts.push(cell.ab ? 'Versuch nie abgegeben' : 'kein Versuch');
  if (cell.n) parts.push(cell.n + ' Versuch(e)');
  return parts.join(' · ');
}

function isOverdue(cid, act) {
  const d = S.due[cid] && S.due[cid][act];
  return !!d && Date.now() > new Date(d + 'T23:59:59').getTime();
}

function stats(c) {
  const d = S.data[c.id];
  if (!d) return null;
  const hidden = S.hidden[c.id] || [];
  const acts = d.activities.filter(a => !hidden.includes(a));
  const gf = groupFilter(c);
  const names = Object.keys(d.students).filter(n => !gf || gf.has(norm(n))).sort(collator.compare);
  let done = 0, fail = 0, total = 0, newDone = 0;
  const perStudent = names.map(n => {
    const open = [], failed = [], prog = [];
    acts.forEach(a => {
      const cell = d.students[n][a];
      const e = eff(c.id, a, cell);
      total++;
      if (e === 'done') { done++; if (cell.since > prevVisit && prevVisit) newDone++; }
      else if (e === 'fail') { fail++; failed.push(a); }
      else if (e === 'progress') { prog.push(a); open.push(a); }
      else open.push(a);
    });
    return { name: n, open, failed, prog };
  });
  const perAct = acts.map(a => {
    const openNames = [], failNames = [], progNames = [], grades = [];
    names.forEach(n => {
      const cell = d.students[n][a];
      const e = eff(c.id, a, cell);
      if (e === 'open') openNames.push(n);
      else if (e === 'progress') { progNames.push(n); openNames.push(n); }
      else if (e === 'fail') failNames.push(n);
      if ((e === 'done' || e === 'fail') && cell && typeof cell.g === 'number') grades.push(cell.g);
    });
    const avg = grades.length ? grades.reduce((x, y) => x + y, 0) / grades.length : null;
    return { name: a, openNames, failNames, progNames, avg, done: names.length - openNames.length - failNames.length };
  });
  return { d, acts, names, done, fail, total, newDone, perStudent, perAct,
    behind: perStudent.filter(p => p.open.length || p.failed.length).length };
}

/* ---------- Rendering ---------- */
function render() {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === view.tab));
  renderStatus();
  const main = $('#main');
  const ae = document.activeElement, caret = ae && ae.id === 'lg-q' ? [ae.selectionStart, ae.selectionEnd] : null;
  setHTML(main, view.tab === 'search' ? renderSearch()
    : view.tab === 'overview' ? (view.course ? renderCourse() : renderOverview())
    : view.tab === 'talk' ? renderTalk()
    : view.tab === 'log' ? Logbook.render()
    : renderSettings());
  const q = caret && $('#lg-q');   // Suchfeld im Logbuch: Eingabe läuft beim Neuzeichnen weiter
  if (q) { q.focus({ preventScroll: true }); q.setSelectionRange(...caret); }
  renderProgress();   // Knöpfe der neu gezeichneten Seite angleichen
}

function renderProgress() {
  const p = S.progress;
  const on = !!p && Date.now() - p.at < 100000;   // älter = Abruf wurde abgebrochen (z. B. Firefox beendet)
  const b = $('#refresh');
  b.disabled = on;
  b.textContent = !on ? 'Jetzt aktualisieren' : p.total > 1 ? `Lädt … ${p.done}/${p.total} Kurse` : 'Lädt …';
  b.title = on ? `${p.pages} Seiten abgerufen` : '';
  document.querySelectorAll('[data-action=refresh-course]').forEach(x => { x.disabled = on; });
}

// Einzelnen Kurs aktualisieren (kurz sammeln, falls mehrere Aktivitäten nacheinander angehakt werden)
const courseTimers = {};
function refreshCourseSoon(cid, ms) {
  clearTimeout(courseTimers[cid]);
  courseTimers[cid] = setTimeout(() => browser.runtime.sendMessage({ type: 'mf-refresh', course: cid }), ms);
}

window.addEventListener('mf-redraw', () => render());

function renderStatus() {
  renderProgress();
  const states = Object.values(S.status);
  const login = states.some(s => s.state === 'login');
  const errs = states.filter(s => s.state === 'error' || s.state === 'noaccess' || s.state === 'partial').length;
  let html = `Zuletzt aktualisiert: ${fmt(S.lastRun)}`;
  if (S.settings.autoRefresh) html += ` · automatisch alle ${S.settings.intervalMin} Min. (solange Firefox offen ist)`;
  if (login) html += ` · <span class="warn">Nicht angemeldet – <a href="https://lernplattform.bycs.de/" target="_blank" rel="noopener">jetzt in der Lernplattform einloggen</a></span>`;
  if (errs) html += ` · <span class="warn">${errs} Kurs(e) mit Fehler</span>`;
  setHTML($('#statusline'), html);
}

function bar(st) {
  if (!st.total) return '<div class="bar"></div>';
  const d = (st.done / st.total) * 100, f = (st.fail / st.total) * 100;
  return `<div class="bar"><span class="d" style="width:${d}%"></span><span class="f" style="width:${f}%"></span></div>`;
}

function renderOverview() {
  const logs = Logbook.tiles();
  const none = `<div class="empty"><p>Noch keine Kurse hinterlegt.</p>
      <button class="primary" data-action="goto-settings">Ersten Kurs hinzufügen</button></div>`;
  const cards = S.courses.map(c => {
    const st = stats(c);
    const status = S.status[c.id];
    const err = status && status.state !== 'ok' ? `<div style="margin-top:8px"><span class="pill err">${esc(status.msg || 'Fehler')}</span></div>` : '';
    const drag = `draggable="true" data-drag="${esc(ckey(c))}"`;
    if (!st) {
      return `<div class="card" ${drag}><h2><span class="grip" title="zum Verschieben ziehen">⠿</span>${esc(courseLabel(c))}</h2>
        <div class="sub">Kurs-ID ${esc(c.id)}${c.groupName ? ' · Gruppe ' + esc(c.groupName) : ''}</div>
        ${(S.status[c.id] || {}).books ? `<p>Dieser Kurs enthält keine Tests oder Aufgaben, aber ${S.status[c.id].books.length > 1 ? 'Datenbanken' : 'eine Datenbank'}. Ist das ein Logbuch?</p>
          ${S.status[c.id].books.map(b => `<button class="primary" data-lb="take" data-cmid="${esc(b.cmid)}" data-course="${esc(ckey(c))}" data-label="${esc(S.status[c.id].books.length > 1 ? b.name : c.label || b.name)}">„${esc(b.name)}“ im Logbuch öffnen</button>`).join(' ')}`
        : `<p class="sub">Noch keine Daten – „Jetzt aktualisieren“ klicken.</p>${err}`}</div>`;
    }
    if (c.groupName && !st.names.length) {
      return `<div class="card" ${drag}><h2><span class="grip" title="zum Verschieben ziehen">⠿</span>${esc(courseLabel(c))}</h2>
        <p class="sub">Für die Gruppe „${esc(c.groupName)}“ wurde niemand im Testbericht gefunden.</p>
        <p class="sub">Zum Vergleich (nur auf deinem Bildschirm): Gruppenübersicht liefert „${esc(((st.d.groups || {})[c.groupName] || [])[0] || '–')}“, Testbericht liefert „${esc(Object.keys(st.d.students)[0] || '–')}“.</p>${err}</div>`;
    }
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
    const overdue = st.perAct.filter(a => isOverdue(c.id, a.name) && (a.openNames.length || a.failNames.length)).length;
    return `<div class="card click" ${drag} data-action="open-course" data-id="${esc(ckey(c))}">
      <h2><span class="grip" title="zum Verschieben ziehen">⠿</span>${esc(courseLabel(c))}</h2>
      <div class="sub">${st.names.length} SuS · ${st.acts.length} Aktivitäten · Stand ${fmt(st.d.fetchedAt)}</div>
      <div class="big">${pct}%</div>${bar(st)}
      <div class="facts">
        <span><span class="pill ${st.behind ? 'open' : 'done'}">${st.behind}</span> SuS mit Offenem</span>
        ${st.fail ? `<span><span class="pill fail">${st.fail}</span> unter Mindestpunkten</span>` : ''}
        ${overdue ? `<span><span class="pill open">${overdue}</span> überfällige Aktivität(en)</span>` : ''}
        ${st.newDone ? `<span><span class="pill new">+${st.newDone}</span> neu erledigt seit letztem Besuch</span>` : ''}
      </div>${err}</div>`;
  }).join('');
  return `<h2 class="part">Kurse</h2>${cards ? `<div class="grid">${cards}</div><p class="hint">Tipp: Kurs-Kacheln lassen sich mit der Maus an eine andere Stelle ziehen.</p>` : none}
    <h2 class="part">Logbücher</h2>${logs ? `<div class="grid">${logs}</div>` : '<p class="hint">Hier erscheinen Logbücher, in denen SuS ihr Arbeitsverhalten festhalten. <button class="link" data-lb="new">Logbuch hinzufügen</button></p>'}`;
}

function actCard(c, st, a) {
  const pa = st.perAct.find(x => x.name === a);
  const due = (S.due[c.id] || {})[a] || '';
  const min = (S.minScore[c.id] || {})[a];
  const od = isOverdue(c.id, a) && pa && (pa.openNames.length || pa.failNames.length);
  const meta = (st.d.meta || {})[a] || {};
  const type = meta.type || 'quiz';
  const isAssign = type === 'assign';
  const doneWord = { quiz: 'beendet', assign: 'abgegeben', h5p: 'bearbeitet', scorm: 'bearbeitet' }[type];
  const progWord = isAssign ? 'Entwurf' : 'in Bearb.';
  const missing = pa ? [...pa.openNames.map(n => pa.progNames.includes(n) ? `${n} (${progWord})` : n), ...pa.failNames.map(n => n + ' (zu wenig P.)')] : [];
  const B = 'https://lernplattform.bycs.de';
  const mebisUrl = type === 'assign' ? `${B}/mod/assign/view.php?id=${encodeURIComponent(meta.cmid)}&action=grading`
    : type === 'quiz' ? `${B}/mod/quiz/report.php?id=${encodeURIComponent(meta.cmid)}&mode=overview`
    : meta.itemid ? `${B}/grade/report/singleview/index.php?id=${encodeURIComponent(c.id)}&item=grade&itemid=${encodeURIComponent(meta.itemid)}`
    : `${B}/grade/report/grader/index.php?id=${encodeURIComponent(c.id)}`;
  const withContent = isAssign ? st.names.filter(n => { const x = st.d.students[n][a]; return x && x.s !== 'open' && ((x.files && x.files.length) || x.txt); }) : [];
  const ungraded = isAssign ? withContent.filter(n => !st.d.students[n][a].gr).length : 0;
  const optsOpen = !!view.opts[a];
  const optSummary = [due ? `fällig ${new Date(due).toLocaleDateString('de-DE')}` : '', (min ?? '') !== '' ? `mind. ${fmtNum(min)} P.` : ''].filter(Boolean).join(' · ');
  const t = st.names.length || 1;
  return `<div class="act ${type}">
    <div class="name"><span class="type">${TYPE[type].label}</span> <a href="${esc(mebisUrl)}" target="_blank" rel="noopener">${esc(a)}</a></div>
    ${pa ? `<div class="bar"><span class="d" style="width:${pa.done / t * 100}%"></span><span class="f" style="width:${pa.failNames.length / t * 100}%"></span></div>
    <div class="row"><span>${pa.done}/${st.names.length} ${doneWord}${pa.failNames.length ? `, ${pa.failNames.length} unter Min.` : ''}${pa.progNames.length ? `, ${pa.progNames.length} ${progWord}` : ''}${isAssign && withContent.length ? ` · ${ungraded} unbewertet` : ''}${pa.avg !== null ? ` · Ø ${fmtNum(pa.avg)}${meta.max ? '/' + fmtNum(meta.max) : ''} P.` : ''}</span>
      ${missing.length ? `<button class="link" data-action="copy" data-text="${esc(missing.join(', '))}">Namen kopieren</button>` : ''}</div>
    ${missing.length && missing.length <= 8 ? `<div class="names">${esc(missing.join(', '))}</div>` : ''}` : ''}
    ${isAssign && withContent.length ? `<div class="row viewbtns">
      <button data-action="sample" data-act="${esc(a)}" data-n="5">Stichprobe: 5 zufällige</button>
      <button data-action="view-all" data-act="${esc(a)}">alle ${withContent.length} durchblättern</button>
      ${ungraded && ungraded < withContent.length ? `<button data-action="view-ungraded" data-act="${esc(a)}">nur unbewertete</button>` : ''}
    </div>` : ''}
    <div class="row optline">
      <span class="${od ? 'overdue' : 'sub'}">${esc(optSummary)}</span>
      <span><button class="link" data-action="opts" data-act="${esc(a)}">${optsOpen ? 'Optionen schließen' : '⚙ Optionen'}</button>
      <button class="link" data-action="toggle-act" data-act="${esc(a)}">ausblenden</button></span>
    </div>
    ${optsOpen ? `<div class="row opts">
      <label class="${od ? 'overdue' : ''}">fällig bis <input type="date" data-action="due" data-act="${esc(a)}" value="${esc(due)}"></label>
      ${isAssign ? '' : `<label title="Wer weniger Punkte hat, erscheint in der Gesprächsliste">mind. <input type="number" min="0" step="0.5" style="width:62px" data-action="min" data-act="${esc(a)}" value="${esc(min ?? '')}"> P.</label>`}
      <span class="hint">Nur für dieses Dashboard (rote Markierung, Gesprächsliste) – wird nicht an Mebis übertragen.</span>
    </div>` : ''}
  </div>`;
}

function pickPanel(c, st) {
  const hidden = new Set(S.hidden[c.id] || []);
  const byType = {};
  st.d.activities.forEach(a => { const t = typeOf(c.id, a); (byType[t] = byType[t] || []).push(a); });
  const groups = TYPE_ORDER.filter(t => byType[t]).map(t => `
    <div class="pick-group">
      <div class="pick-head"><strong>${TYPE[t].plural}</strong>
        <button class="link" data-action="pick-all" data-type="${t}">alle</button>
        <button class="link" data-action="pick-none" data-type="${t}">keine</button></div>
      ${byType[t].map(a => `<label class="pick-item"><input type="checkbox" data-action="pick" data-act="${esc(a)}" ${hidden.has(a) ? '' : 'checked'}> ${esc(a)}</label>`).join('')}
    </div>`).join('');
  const status = S.status[c.id] || {};
  const errs = (status.all || []).map(x => `<li>${esc(x)}</li>`).join('');
  return `<div class="card pick">${groups}
    <div class="diag hint"><strong>H5P/Lernpakete:</strong> ${esc(st.d.gbInfo || 'noch nicht abgerufen – „Jetzt aktualisieren“ klicken')}
      ${errs ? `<br><strong>Hinweise beim letzten Abruf:</strong><ul>${errs}</ul>` : ''}</div>
    <p class="hint">Ausgewählte Aktivitäten erscheinen in Karten, Tabelle, Kachel-Prozentwert und Gesprächsliste. Neue Aktivitäten im Kurs sind zunächst eingeblendet.</p></div>`;
}

function renderCourse() {
  const c = S.courses.find(x => ckey(x) === view.course);
  if (!c) { view.course = null; return renderOverview(); }
  const st = stats(c);
  const layout = (S.ui && S.ui.layout) || 'acts';
  const total = st ? st.d.activities.length : 0;
  const head = `<div class="toolbar">
      <button data-action="back">← Übersicht</button>
      <h2>${esc(courseLabel(c))}</h2>
      ${st ? `<button data-action="toggle-pick" class="${view.pick ? 'active' : ''}">Aktivitäten auswählen (${st.acts.length}/${total})</button>` : ''}
      <label>Ansicht <select data-action="layout">
        <option value="acts" ${layout === 'acts' ? 'selected' : ''}>Aktivitäten oben</option>
        <option value="table" ${layout === 'table' ? 'selected' : ''}>SuS-Liste oben</option>
      </select></label>
      <label><input type="checkbox" data-action="only-open" ${view.onlyOpen ? 'checked' : ''}> nur SuS mit Offenem</label>
      <label>Sortierung <select data-action="sort">
        <option value="open" ${view.sort === 'open' ? 'selected' : ''}>meiste offen zuerst</option>
        <option value="name" ${view.sort === 'name' ? 'selected' : ''}>alphabetisch</option>
      </select></label>
      <button data-action="refresh-course" data-id="${esc(c.id)}">Nur diesen Kurs aktualisieren</button>
      <a href="https://lernplattform.bycs.de/course/overview.php?id=${encodeURIComponent(c.id)}" target="_blank" rel="noopener">Kurs in Mebis</a>
    </div>`;
  if (!st) return head + `<div class="empty">Noch keine Daten für diesen Kurs.</div>`;

  const pick = view.pick ? pickPanel(c, st) : '';
  const actCards = st.acts.length
    ? `<div class="acts">${st.acts.map(a => actCard(c, st, a)).join('')}</div>`
    : `<div class="empty">Keine Aktivität ausgewählt – „Aktivitäten auswählen“ oben nutzen.</div>`;

  let rows = st.perStudent.slice();
  if (view.onlyOpen) rows = rows.filter(r => r.open.length || r.failed.length);
  if (view.sort === 'open') rows.sort((a, b) => (b.open.length + b.failed.length) - (a.open.length + a.failed.length) || collator.compare(a.name, b.name));

  const th = st.acts.map(a => { const t = typeOf(c.id, a); return `<th class="act-h is-${t}" title="${TYPE[t].label}: ${esc(a)}"><div>${TYPE[t].icon}${esc(a)}</div></th>`; }).join('');
  const tr = rows.map(r => {
    const cells = st.acts.map(a => {
      const cell = st.d.students[r.name][a];
      const e = eff(c.id, a, cell);
      const isNew = e === 'done' && prevVisit && cell.since > prevVisit;
      const hasG = cell && typeof cell.g === 'number';
      const isAssign = typeOf(c.id, a) === 'assign';
      if (cell) cell.__name = r.name;
      const viewable = isAssign && cell && cell.s !== 'open' && ((cell.files && cell.files.length) || cell.txt);
      const seen = viewable && S.viewed[`${c.id}|${a}|${r.name}`];
      const sym = (e === 'done' || e === 'fail')
        ? (hasG && (!isAssign || cell.gr) ? fmtNum(cell.g) : (cell.pe ? '?' : (isAssign ? '📄' : '✓')))
        : e === 'progress' ? '…' : '✗';
      const attrs = viewable ? ` data-action="view-one" data-act="${esc(a)}" data-name="${esc(r.name)}"` : '';
      return `<td class="c-${e}${isNew ? ' c-new' : ''}${viewable ? ' c-click' : ''}${seen ? ' c-seen' : ''}"${attrs} title="${esc(cellTip(cell, a, c.id))}${isNew ? ' (neu)' : ''}">${sym}</td>`;
    }).join('');
    const n = r.open.length + r.failed.length;
    return `<tr><td class="n">${esc(r.name)}</td><td>${n ? `<span class="pill open">${n}</span>` : '<span class="pill done">0</span>'}</td>${cells}</tr>`;
  }).join('');

  const table = !st.acts.length ? '' : rows.length
    ? `<div class="tablewrap"><table class="matrix"><thead><tr><th class="n">Name</th><th>offen</th>${th}</tr></thead><tbody>${tr}</tbody></table></div>`
    : `<div class="empty">Alle SuS haben alle ausgewählten Aktivitäten erledigt.</div>`;
  const legend = `<p class="hint"><strong>Tests:</strong> Zahl = beste Punktzahl · ? = Bewertung ausstehend · … = in Bearbeitung · orange = unter Mindestpunktzahl. <strong>Aufgaben (✎):</strong> 📄 = abgegeben, unbewertet (Klick öffnet die Abgabe) · Zahl = bewertet · … = Entwurf · Punkt in der Ecke = schon angesehen. <strong>H5P (▶) / Lernpakete (▣):</strong> Zahl = Punkte laut Bewertungsübersicht. <strong>Alle:</strong> ✗ = nichts abgegeben/bearbeitet · blauer Rahmen = neu seit deinem letzten Besuch (${fmt(prevVisit)}).</p>`;

  return head + pick + (layout === 'table'
    ? table + legend + `<h3 class="sect">Aktivitäten</h3>` + actCards
    : actCards + table + legend);
}

function renderTalk() {
  const blocks = S.courses.map(c => {
    const st = stats(c);
    if (!st) return '';
    let items = st.perStudent.filter(p => p.open.length || p.failed.length);
    if (view.onlyOverdue) {
      items = items.map(p => ({ ...p, open: p.open.filter(a => isOverdue(c.id, a)), failed: p.failed.filter(a => isOverdue(c.id, a)) }))
        .filter(p => p.open.length || p.failed.length);
    }
    if (!items.length) return '';
    items.sort((a, b) => (b.open.length + b.failed.length) - (a.open.length + a.failed.length) || collator.compare(a.name, b.name));
    const talkedN = items.filter(p => S.talked[`${c.id}|${p.name}`]).length;
    const html = items.map(p => {
      const key = `${c.id}|${p.name}`;
      const t = S.talked[key];
      const what = [
        ...p.open.map(a => `<span class="pill ${isOverdue(c.id, a) ? 'open' : ''}" style="${isOverdue(c.id, a) ? '' : 'background:#eef1f4'}">${esc(a)}${p.prog.includes(a) ? (typeOf(c.id, a) === 'assign' ? ' (nur Entwurf)' : ' (in Bearb.)') : ''}</span>`),
        ...p.failed.map(a => `<span class="pill fail">${esc(a)} (zu wenig Punkte)</span>`)
      ].join('');
      return `<div class="talk-item ${t ? 'talked' : ''}">
        <label><input type="checkbox" data-action="talked" data-key="${esc(key)}" ${t ? 'checked' : ''}></label>
        <div class="who">${esc(p.name)}<div class="sub">${p.open.length + p.failed.length} offen${t ? ` · angesprochen am ${fmtDay(t)}` : ''}</div></div>
        <div class="what">${what}</div></div>`;
    }).join('');
    const k = ckey(c);
    return `<details class="talk-course" data-key="${esc(k)}" ${view.talkOpen.has(k) ? 'open' : ''}>
      <summary><strong>${esc(courseLabel(c))}</strong>
        <span class="pill open">${items.length}</span> SuS mit Offenem${talkedN ? ` · ${talkedN} angesprochen` : ''}</summary>
      <div class="talk-list">${html}</div></details>`;
  }).join('');
  return `<div class="toolbar"><h2>Gesprächsliste</h2>
      <label><input type="checkbox" data-action="only-overdue" ${view.onlyOverdue ? 'checked' : ''}> nur überfällige Aktivitäten</label>
      <button data-action="talk-expand">alle aufklappen</button>
      <button data-action="talk-collapse">alle zuklappen</button>
      <button data-action="reset-talked">Häkchen „angesprochen“ zurücksetzen</button></div>` +
    (blocks || `<div class="empty">Niemand mit offenen Aktivitäten.</div>`) +
    `<p class="hint">Rot markiert: Fälligkeit überschritten (Fälligkeit in der Kursansicht unter „⚙ Optionen“ setzen). Grau: offen ohne Fälligkeit.</p>`;
}

/* ---------- Schülersuche (kursübergreifend) ---------- */
function statusText(c, a, cell) {
  const t = typeOf(c.id, a);
  const e = eff(c.id, a, cell);
  const meta = (S.data[c.id].meta || {})[a] || {};
  const pts = cell && typeof cell.g === 'number' ? `${fmtNum(cell.g)}${meta.max ? ' / ' + fmtNum(meta.max) : ''} P.` : '';
  if (t === 'assign') {
    if (!cell || cell.s === 'open') return { e, txt: 'keine Abgabe' };
    if (cell.s === 'progress') return { e, txt: 'nur Entwurf' };
    return { e, txt: (cell.gr ? `bewertet${pts ? ': ' + pts : ''}` : 'abgegeben, unbewertet') + (cell.sub ? ` · ${cell.sub}` : '') };
  }
  if (t === 'quiz') {
    if (e === 'progress') return { e, txt: 'in Bearbeitung' };
    if (e === 'done' || e === 'fail') return { e, txt: (pts || (cell.pe ? 'Bewertung ausstehend' : 'beendet')) + (e === 'fail' ? ' – unter Mindestpunktzahl' : '') + (cell.n > 1 ? ` · ${cell.n} Versuche` : '') };
    return { e, txt: cell && cell.ab ? 'Versuch nie abgegeben' : 'kein Versuch' };
  }
  if (e === 'done' || e === 'fail') return { e, txt: pts + (e === 'fail' ? ' – unter Mindestpunktzahl' : '') };
  return { e, txt: 'noch nicht bearbeitet' };
}

function renderSearch() {
  const q = norm(view.q);
  if (q.length < 2) return `<div class="empty">Mindestens zwei Buchstaben eingeben.</div>`;
  const toks = q.split(' ');
  // Treffer je Kurs-ID nur einmal: Eintrag mit passender Gruppe bevorzugen
  const hits = {};   // normName → {name, entries:[{c, st}]}
  const seen = {};
  S.courses.forEach(c => {
    const st = stats(c);
    if (!st) return;
    st.names.forEach(n => {
      const k = norm(n);
      if (!toks.every(t => k.includes(t))) return;
      const sk = `${c.id}|${k}`;
      if (seen[sk] && !c.groupName) return;
      hits[k] = hits[k] || { name: n, entries: [] };
      if (seen[sk]) hits[k].entries = hits[k].entries.filter(x => x.c.id !== c.id);
      seen[sk] = true;
      hits[k].entries.push({ c, st, key: n });
    });
  });
  const list = Object.values(hits).sort((a, b) => collator.compare(a.name, b.name));
  const logs = Logbook.search(toks);
  if (!list.length && !logs.html) return `<div class="empty">Niemand mit „${esc(view.q)}“ gefunden.</div>`;
  const shown = list.slice(0, 8);
  const more = list.length > shown.length ? `<p class="hint">${list.length - shown.length} weitere Treffer – Suche genauer eingeben.</p>` : '';
  const chips = list.length > 1 ? `<div class="chips">${list.map(h => `<button data-action="search-pick" data-q="${esc(h.name)}">${esc(h.name)}</button>`).join('')}</div>` : '';
  return `<div class="toolbar"><h2>Suche: „${esc(view.q)}“</h2><span class="sub">${S.courses.length ? `${list.length} Treffer in Kursen` : ''}${S.courses.length && (S.logbooks || []).length ? ' · ' : ''}${(S.logbooks || []).length ? `${logs.count} in Logbüchern` : ''}</span>
      <button data-action="search-clear">Suche schließen</button></div>` + chips +
    shown.map(h => {
      let tot = 0, ok = 0;
      const blocks = h.entries.map(({ c, st, key }) => {
        const rows = st.acts.map(a => {
          const cell = st.d.students[key][a];
          const { e, txt } = statusText(c, a, cell);
          tot++; if (e === 'done') ok++;
          const t = typeOf(c.id, a);
          const viewable = t === 'assign' && cell && cell.s !== 'open' && ((cell.files && cell.files.length) || cell.txt);
          return `<tr class="r-${e}"><td><span class="type t-${t}">${TYPE[t].label}</span></td><td>${esc(a)}${isOverdue(c.id, a) && e !== 'done' ? ' <span class="pill open">überfällig</span>' : ''}</td>
            <td class="st">${esc(txt)}</td>
            <td>${viewable ? `<button class="link" data-action="search-view" data-cid="${esc(c.id)}" data-act="${esc(a)}" data-name="${esc(key)}">Abgabe ansehen</button>` : ''}</td></tr>`;
        }).join('');
        const p = st.perStudent.find(x => x.name === key) || { open: [], failed: [] };
        const pct = st.acts.length ? Math.round(100 * (st.acts.length - p.open.length - p.failed.length) / st.acts.length) : 0;
        const talked = S.talked[`${c.id}|${key}`];
        return `<div class="s-course">
          <div class="s-head"><strong>${esc(courseLabel(c))}</strong>
            <span class="sub">${pct}% erledigt · ${p.open.length + p.failed.length} offen${talked ? ` · angesprochen am ${fmtDay(talked)}` : ''}</span>
            <button class="link" data-action="open-course-from-search" data-id="${esc(ckey(c))}">Kurs öffnen</button></div>
          ${rows ? `<table class="s-table">${rows}</table>` : '<p class="hint">Keine ausgewählten Aktivitäten.</p>'}</div>`;
      }).join('');
      return `<div class="card s-card"><h2>${esc(h.name)}</h2>
        <div class="sub">${h.entries.length} Kurs(e) · insgesamt ${ok} von ${tot} ausgewählten Aktivitäten erledigt</div>${blocks}</div>`;
    }).join('') + more + (logs.html ? `<h2 class="part">Logbücher</h2>${logs.html}` : '') + (!list.length ? '' :
    `<p class="hint">Es werden nur die unter „Aktivitäten auswählen“ angehakten Aktivitäten gezeigt.</p>`);
}

function groupSelect(c, i) {
  const groups = Object.keys((S.data[c.id] && S.data[c.id].groups) || {}).sort(collator.compare);
  if (!groups.length) return `<span class="hint">Gruppen nach dem ersten Abruf wählbar</span>`;
  const opts = [`<option value="">alle SuS</option>`, ...groups.map(g =>
    `<option value="${esc(g)}" ${g === c.groupName ? 'selected' : ''}>${esc(g)} (${S.data[c.id].groups[g].length})</option>`)];
  return `<label class="hint">Gruppe <select data-action="group" data-i="${i}">${opts.join('')}</select></label>`;
}

function renderSettings() {
  const list = S.courses.map((c, i) => {
    const st = S.status[c.id];
    const badge = !st ? '<span class="pill">noch nicht abgerufen</span>'
      : st.state === 'ok' ? `<span class="pill done">ok · ${fmt(st.at)}</span>`
      : st.state === 'partial' ? `<span class="pill fail">${esc(st.msg)}</span>`
      : `<span class="pill err">${esc(st.msg)}</span>`;
    return `<div class="citem">
      <div class="grow"><strong>${esc(courseLabel(c))}</strong>
        <div class="sub">Kurs-ID ${esc(c.id)}</div></div>
      ${groupSelect(c, i)}
      ${badge}
      <button data-action="add-group" data-i="${i}" title="Denselben Kurs ein weiteres Mal anlegen, z. B. für eine andere Klasse">+ weitere Gruppe</button>
      <button data-action="rename" data-i="${i}">umbenennen</button>
      <button class="danger" data-action="remove" data-i="${i}">entfernen</button></div>`;
  }).join('');
  return `
  <div class="card section"><h2>Kurs hinzufügen</h2>
    <div class="form" style="grid-template-columns: 2fr 1.4fr auto">
      <label>Kurs-Link oder Kurs-ID<input id="f-url" placeholder="https://lernplattform.bycs.de/course/view.php?id=…"></label>
      <label>Anzeigename (z. B. „9b Genetik“)<input id="f-label" placeholder="optional"></label>
      <button class="primary" data-action="add">Hinzufügen</button>
    </div>
    <p class="hint">Tests, Aufgaben, H5P-Inhalte und Lernpakete des Kurses werden automatisch gefunden; in der Kursansicht wählst du unter „Aktivitäten auswählen“, welche angezeigt werden. Sind mehrere Klassen im selben Kurs, wähle nach dem ersten Abruf in der Liste unten die Gruppe aus. Mit „+ weitere Gruppe“ legst du denselben Kurs für eine zweite Klasse an – jede Gruppe bekommt dann eine eigene Kachel.</p>
    <div class="clist">${list || '<p class="hint">Noch keine Kurse.</p>'}</div>
  </div>
  <div class="card section"><h2>Automatische Aktualisierung</h2>
    <label><input type="checkbox" id="s-auto" ${S.settings.autoRefresh ? 'checked' : ''}> automatisch aktualisieren, alle
      <input type="number" id="s-int" min="15" step="15" value="${esc(S.settings.intervalMin)}" style="width:80px"> Minuten</label>
    <button data-action="save-settings">Speichern</button>
    <p class="hint">Funktioniert, solange Firefox läuft und du in der Lernplattform angemeldet bist. Ist die Anmeldung abgelaufen, erscheint ein rotes „!“ am Symbol; nach dem Einloggen wird automatisch nachgeladen.</p>
  </div>
  <div class="card section"><h2>Datenschutz</h2>
    <p class="hint">Gespeichert werden nur Namen, Status, Punkte, Abgabezeitpunkte und Dateinamen – keine Antworttexte und keine Abgabedateien. Logbuch-Einträge und Abgaben werden beim Ansehen nur in den Arbeitsspeicher geladen und spätestens beim Schließen des Tabs verworfen; es entsteht keine Datei auf dem Rechner. Alles lokal in diesem Firefox-Profil. Es gibt keinen Server und keine Übertragung an Dritte. Zum Schuljahresende alles löschen.</p>
    <button class="danger" data-action="wipe-data">Alle Schülerdaten löschen (Kurse bleiben)</button>
    <button class="danger" data-action="wipe-all">Alles löschen (inkl. Kursliste)</button>
  </div>`;
}

/* ---------- Ereignisse ---------- */
function parseCourseInput(v) {
  v = String(v || '').trim();
  if (/\/mod\//.test(v)) return 'mod';
  const m = /[?&](?:id|course)=(\d+)/.exec(v);
  if (m) return m[1];
  if (/^\d+$/.test(v)) return v;
  return null;
}

document.addEventListener('click', async e => {
  const tab = e.target.closest('.tab');
  if (tab) { view.tab = tab.dataset.tab; view.course = null; view.q = ''; $('#search').value = ''; render(); return; }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  if (el.tagName === 'INPUT' || el.tagName === 'SELECT') return; // via change
  if (a === 'goto-settings') { view.tab = 'settings'; render(); }
  else if (a === 'open-course') { view.course = el.dataset.id; render(); window.scrollTo(0, 0); }
  else if (a === 'back') { view.course = null; render(); }
  else if (a === 'copy') {
    try { await navigator.clipboard.writeText(el.dataset.text); el.textContent = 'kopiert ✓'; setTimeout(render, 1200); }
    catch (err) { prompt('Namen zum Kopieren:', el.dataset.text); }
  }
  else if (a === 'toggle-act') {
    const cid = curCid(), act = el.dataset.act;
    const h = new Set(S.hidden[cid] || []);
    if (h.has(act)) { h.delete(act); refreshCourseSoon(cid, 1500); } else h.add(act);
    S.hidden[cid] = [...h]; await save({ hidden: S.hidden });
  }
  else if (a === 'toggle-pick') { view.pick = !view.pick; render(); }
  else if (a === 'search-pick') { view.q = el.dataset.q; $('#search').value = view.q; render(); }
  else if (a === 'search-clear') { view.q = ''; $('#search').value = ''; view.tab = 'overview'; render(); }
  else if (a === 'search-view') { Viewer.open(el.dataset.cid, el.dataset.act, [el.dataset.name], 0); }
  else if (a === 'open-course-from-search') { view.tab = 'overview'; view.course = el.dataset.id; view.q = ''; $('#search').value = ''; render(); window.scrollTo(0, 0); }
  else if (a === 'opts') { view.opts[el.dataset.act] = !view.opts[el.dataset.act]; render(); }
  else if (a === 'pick-all' || a === 'pick-none') {
    const cid = curCid();
    const acts = (S.data[cid] ? S.data[cid].activities : []).filter(x => typeOf(cid, x) === el.dataset.type);
    const h = new Set(S.hidden[cid] || []);
    if (a === 'pick-all' && acts.some(x => h.has(x))) refreshCourseSoon(cid, 1500);
    acts.forEach(x => a === 'pick-all' ? h.delete(x) : h.add(x));
    S.hidden[cid] = [...h]; await save({ hidden: S.hidden });
  }
  else if (a === 'talk-expand') { S.courses.forEach(c => view.talkOpen.add(ckey(c))); render(); }
  else if (a === 'talk-collapse') { view.talkOpen.clear(); render(); }
  else if (a === 'add') {
    const db = Logbook.cmidOf($('#f-url').value);
    if (db) { await Logbook.addBook(db, $('#f-label').value.trim()); return; }   // Logbuch-Link im Kursfeld
    const id = parseCourseInput($('#f-url').value);
    if (id === 'mod') { alert('Das ist der Link zu einem einzelnen Test. Bitte den Link zum Kurs bzw. zur Kursübersicht eintragen (…/course/overview.php?id=…) – die Tests werden dann automatisch gefunden.'); return; }
    if (!id) { alert('Bitte einen Kurs-Link (mit id=…) oder eine Kurs-ID eingeben.'); return; }
    if (S.courses.some(c => String(c.id) === id)) { alert('Dieser Kurs ist schon hinterlegt. Für eine weitere Klasse in der Liste „+ weitere Gruppe“ verwenden.'); return; }
    S.courses.push({ id, label: $('#f-label').value.trim(), groupName: '' });
    await save({ courses: S.courses });
    $('#f-url').value = ''; $('#f-label').value = '';
    render();   // sofort anzeigen, nicht erst nach dem Abruf
    refreshCourseSoon(id, 0);   // nur den neuen Kurs abrufen
  }
  else if (a === 'refresh-course') { refreshCourseSoon(el.dataset.id, 0); el.disabled = true; }
  else if (a === 'view-one' || a === 'view-all' || a === 'view-ungraded' || a === 'sample') {
    const c = S.courses.find(x => ckey(x) === view.course);
    const st = c && stats(c);
    if (!st) return;
    const act = el.dataset.act;
    let list = st.names.filter(n => { const x = st.d.students[n][act]; return x && x.s !== 'open' && ((x.files && x.files.length) || x.txt); });
    let start = 0;
    if (a === 'view-ungraded') list = list.filter(n => !st.d.students[n][act].gr);
    if (a === 'sample') {
      list = list.slice();
      for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
      list = list.slice(0, +el.dataset.n || 5);
    }
    if (a === 'view-one') start = Math.max(0, list.indexOf(el.dataset.name));
    Viewer.open(c.id, act, list, start);
  }
  else if (a === 'add-group') {
    const c = S.courses[+el.dataset.i];
    const groups = Object.keys((S.data[c.id] && S.data[c.id].groups) || {});
    const used = S.courses.filter(x => x.id === c.id).map(x => x.groupName);
    const next = groups.find(g => !used.includes(g)) || '';
    S.courses.splice(+el.dataset.i + 1, 0, { id: c.id, label: '', groupName: next });
    await save({ courses: S.courses });
    render();
  }
  else if (a === 'rename') {
    const c = S.courses[+el.dataset.i];
    const n = prompt('Anzeigename:', courseLabel(c));
    if (n !== null) { c.label = n.trim(); await save({ courses: S.courses }); render(); }
  }
  else if (a === 'remove') {
    const c = S.courses[+el.dataset.i];
    if (!confirm(`„${courseLabel(c)}“ und die gespeicherten Daten entfernen?`)) return;
    S.courses.splice(+el.dataset.i, 1);
    if (!S.courses.some(x => x.id === c.id)) { delete S.data[c.id]; delete S.status[c.id]; }
    await save({ courses: S.courses, data: S.data, status: S.status });
    render();
  }
  else if (a === 'save-settings') {
    S.settings = { autoRefresh: $('#s-auto').checked, intervalMin: Math.max(15, +$('#s-int').value || 120) };
    await save({ settings: S.settings });
    await browser.runtime.sendMessage({ type: 'mf-reschedule' });
    el.textContent = 'Gespeichert ✓';
  }
  else if (a === 'reset-talked') {
    if (confirm('Alle „angesprochen“-Häkchen entfernen?')) { S.talked = {}; await save({ talked: {} }); }
  }
  else if (a === 'wipe-data') {
    if (confirm('Alle gespeicherten Schülerdaten löschen?')) {
      await save({ data: {}, status: {}, talked: {}, lastRun: null });
      browser.runtime.sendMessage({ type: 'mf-badge' });
    }
  }
  else if (a === 'wipe-all') {
    if (confirm('Wirklich alles löschen, inklusive Kursliste und Einstellungen?')) {
      await browser.storage.local.clear();
      browser.runtime.sendMessage({ type: 'mf-badge' });
      load();
    }
  }
});

document.addEventListener('change', async e => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  if (a === 'only-open') { view.onlyOpen = el.checked; render(); }
  else if (a === 'only-overdue') { view.onlyOverdue = el.checked; render(); }
  else if (a === 'sort') { view.sort = el.value; render(); }
  else if (a === 'layout') { S.ui = { ...(S.ui || {}), layout: el.value }; await save({ ui: S.ui }); render(); }
  else if (a === 'pick') {
    const cid = curCid();
    const h = new Set(S.hidden[cid] || []);
    if (el.checked) { h.delete(el.dataset.act); refreshCourseSoon(cid, 1500); } else h.add(el.dataset.act);
    S.hidden[cid] = [...h]; await save({ hidden: S.hidden });
  }
  else if (a === 'due') {
    const cid = curCid();
    S.due[cid] = S.due[cid] || {};
    if (el.value) S.due[cid][el.dataset.act] = el.value; else delete S.due[cid][el.dataset.act];
    await save({ due: S.due });
    render();
  }
  else if (a === 'group') {
    S.courses[+el.dataset.i].groupName = el.value;
    await save({ courses: S.courses });
    render();
  }
  else if (a === 'min') {
    const cid = curCid();
    S.minScore[cid] = S.minScore[cid] || {};
    if (el.value !== '') S.minScore[cid][el.dataset.act] = Number(el.value); else delete S.minScore[cid][el.dataset.act];
    await save({ minScore: S.minScore });
    render();
  }
  else if (a === 'talked') {
    if (el.checked) S.talked[el.dataset.key] = Date.now(); else delete S.talked[el.dataset.key];
    await save({ talked: S.talked });
  }
});

// Auf-/Zuklappen der Gesprächsliste merken (toggle-Ereignis blubbert nicht → capture)
document.addEventListener('toggle', e => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.dataset.key) return;
  d.open ? view.talkOpen.add(d.dataset.key) : view.talkOpen.delete(d.dataset.key);
}, true);

// Kacheln per Ziehen sortieren
let dragKey = null;
document.addEventListener('dragstart', e => {
  const card = e.target.closest && e.target.closest('[data-drag]');
  if (!card) return;
  dragKey = card.dataset.drag;
  card.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragKey);
});
document.addEventListener('dragover', e => {
  const card = e.target.closest && e.target.closest('[data-drag]');
  if (!card || !dragKey) return;
  e.preventDefault();
  document.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
  if (card.dataset.drag === dragKey) return;
  const r = card.getBoundingClientRect();
  card.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
});
document.addEventListener('drop', async e => {
  const card = e.target.closest && e.target.closest('[data-drag]');
  if (!card || !dragKey) return;
  e.preventDefault();
  const r = card.getBoundingClientRect();
  const after = e.clientX >= r.left + r.width / 2;
  const from = S.courses.findIndex(c => ckey(c) === dragKey);
  const moved = S.courses.splice(from, 1)[0];
  let to = S.courses.findIndex(c => ckey(c) === card.dataset.drag);
  if (moved && to >= 0) {
    S.courses.splice(after ? to + 1 : to, 0, moved);
    await save({ courses: S.courses });
  } else if (moved) S.courses.splice(from, 0, moved);
  dragKey = null;
  render();
});
document.addEventListener('dragend', () => {
  dragKey = null;
  document.querySelectorAll('.dragging, .drop-before, .drop-after').forEach(x => x.classList.remove('dragging', 'drop-before', 'drop-after'));
});

let searchTimer = null;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    view.q = e.target.value.trim();
    if (view.q) { view.tab = 'search'; view.course = null; }
    else if (view.tab === 'search') view.tab = 'overview';
    render();
  }, 150);
});
$('#search').addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.target.value = ''; view.q = ''; if (view.tab === 'search') view.tab = 'overview'; render(); }
});

$('#refresh').addEventListener('click', async () => {
  const b = $('#refresh');
  b.disabled = true; b.textContent = 'Lädt …';
  Logbook.reload();
  try { await browser.runtime.sendMessage({ type: 'mf-refresh' }); }
  finally { await load(); }
});

// Änderungen aus dem Hintergrund: gesammelt kurz abwarten, dann alles frisch aus dem Speicher lesen
let reloadTimer = null, pendingImportant = false;
browser.storage.onChanged.addListener((changes, area) => {
  if (!S || (area && area !== 'local')) return;
  if ('progress' in changes) {
    S.progress = changes.progress.newValue || null;
    renderProgress();
    if (Object.keys(changes).length === 1) return;   // nur Fortschritt: nicht neu zeichnen
  }
  if (['data', 'courses', 'status', 'hidden', 'lastRun'].some(k => k in changes)) pendingImportant = true;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    const ae = document.activeElement;
    const typing = ae && ae.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(ae.type) && $('#main').contains(ae);
    const important = pendingImportant;
    pendingImportant = false;
    if (typing && !important) {
      S = await browser.storage.local.get(DEFAULTS);
      renderStatus();
      return;
    }
    try { await load(); } catch (e) { console.error('Mebis-Fortschritt: Neuzeichnen fehlgeschlagen', e); }
  }, 250);
});
// Beim Zurückkehren in den Tab sicherheitshalber frisch laden
document.addEventListener('visibilitychange', () => { if (!document.hidden && S && !document.body.classList.contains('viewer-open')) load(); });

(async () => {
  // erst zeichnen, wenn auch logbook.js geladen ist
  if (document.readyState === 'loading') await new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }));
  const { lastVisit } = await browser.storage.local.get({ lastVisit: 0 });
  prevVisit = lastVisit;
  await save({ lastVisit: Date.now() });
  load();
})();


/* ---------- Abgabe-Betrachter ----------
   Dateien werden über die Erweiterung in den Arbeitsspeicher geladen (Blob),
   angezeigt und beim Weiterblättern/Schließen sofort verworfen. Nichts wird
   auf die Festplatte geschrieben. */
const Viewer = (() => {
  let st = null;          // {cid, act, list, i, f, rot}
  let urls = [];          // aktuelle Blob-Adressen
  let token = 0;          // verhindert, dass alte Ladevorgänge neue überschreiben
  let el = null;

  function drop() {
    urls.forEach(u => URL.revokeObjectURL(u));
    urls = [];
    if (el) el.querySelector('.v-body').replaceChildren();
  }
  function build() {
    el = document.createElement('div');
    el.className = 'viewer';
    setHTML(el, `
      <div class="v-head">
        <div class="v-title"><div class="v-name"></div><div class="v-meta sub"></div></div>
        <div class="v-ctrl">
          <span class="v-count sub"></span>
          <button data-v="prev" title="vorherige (←)">◀</button>
          <button data-v="next" title="nächste (→)">▶</button>
          <button data-v="rot" title="drehen (R)">⟳</button>
          <button data-v="fit" title="Größe umschalten (F)">⤢</button>
          <a class="v-grade" target="_blank" rel="noopener">in Mebis bewerten</a>
          <button data-v="close" title="schließen (Esc)">✕</button>
        </div>
      </div>
      <div class="v-files"></div>
      <div class="v-body"></div>
      <div class="v-foot sub">Wird nur angezeigt, nicht gespeichert – beim Weiterblättern oder Schließen sofort verworfen.</div>`);
    document.body.appendChild(el);
    el.addEventListener('click', e => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      const v = b.dataset.v;
      if (v === 'close') close();
      else if (v === 'prev') go(-1);
      else if (v === 'next') go(1);
      else if (v === 'rot') { st.rot = (st.rot + 90) % 360; applyView(); }
      else if (v === 'fit') { st.full = !st.full; applyView(); }
      else if (v === 'file') { st.f = +b.dataset.i; st.rot = 0; load(); }
    });
    document.addEventListener('keydown', e => {
      if (!st || ['INPUT', 'TEXTAREA', 'SELECT'].includes((document.activeElement || {}).tagName)) return;
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'r' || e.key === 'R') { st.rot = (st.rot + 90) % 360; applyView(); }
      else if (e.key === 'f' || e.key === 'F') { st.full = !st.full; applyView(); }
    });
  }
  function applyView() {
    const img = el.querySelector('.v-body img');
    if (img) {
      img.style.transform = `rotate(${st.rot}deg)`;
      img.classList.toggle('full', !!st.full);
    }
  }
  function open(cid, act, list, i) {
    if (!list.length) { alert('Keine ansehbaren Abgaben.'); return; }
    if (!el) build();
    st = { cid, act, list, i, f: 0, rot: 0, full: false };
    el.classList.add('open');
    document.body.classList.add('viewer-open');
    load();
  }
  function close() {
    token++;
    drop();
    st = null;
    if (el) el.classList.remove('open');
    document.body.classList.remove('viewer-open');
    render();
  }
  function go(d) {
    if (!st) return;
    const n = st.i + d;
    if (n < 0 || n >= st.list.length) return;
    st.i = n; st.f = 0; st.rot = 0;
    load();
  }
  async function load() {
    const my = ++token;
    drop();
    const name = st.list[st.i];
    const d = S.data[st.cid];
    const cell = d.students[name][st.act];
    const meta = d.meta[st.act];
    el.querySelector('.v-name').textContent = name;
    el.querySelector('.v-count').textContent = `${st.i + 1} / ${st.list.length}`;
    el.querySelector('.v-meta').textContent = [
      st.act,
      cell.s === 'progress' ? 'Entwurf' : 'abgegeben' + (cell.sub ? ' ' + cell.sub : ''),
      cell.gr ? 'bewertet' + (typeof cell.g === 'number' ? ': ' + fmtNum(cell.g) + (meta.max ? ' / ' + fmtNum(meta.max) : '') : '') : 'noch nicht bewertet'
    ].join(' · ');
    const grade = el.querySelector('.v-grade');
    grade.href = `https://lernplattform.bycs.de/mod/assign/view.php?id=${encodeURIComponent(meta.cmid)}&action=grader${cell.uid ? '&userid=' + encodeURIComponent(cell.uid) : ''}`;
    el.querySelector('[data-v=prev]').disabled = st.i === 0;
    el.querySelector('[data-v=next]').disabled = st.i === st.list.length - 1;

    const files = cell.files || [];
    const tabs = files.map((f, i) => `<button data-v="file" data-i="${i}" class="${i === st.f ? 'active' : ''}">${esc(f.n)}</button>`);
    if (cell.txt) tabs.push(`<button data-v="file" data-i="${files.length}" class="${st.f === files.length ? 'active' : ''}">Texteingabe</button>`);
    setHTML(el.querySelector('.v-files'), tabs.length > 1 ? tabs.join('') : '');
    const body = el.querySelector('.v-body');
    setHTML(body, '<div class="v-msg">lädt …</div>');

    // als angesehen markieren (nur Zeitstempel)
    S.viewed[`${st.cid}|${st.act}|${name}`] = Date.now();
    save({ viewed: S.viewed });

    try {
      if (st.f >= files.length) {
        const r = await browser.runtime.sendMessage({ type: 'mf-text', cmid: meta.cmid, uid: cell.uid, name });
        if (my !== token) return;
        if (r && r.error) throw new Error(r.error);
        const div = document.createElement('div');
        div.className = 'v-text';
        div.textContent = (r && r.text) || '(kein Text gefunden)';
        body.replaceChildren();
        body.appendChild(div);
        return;
      }
      const f = files[st.f];
      const r = await browser.runtime.sendMessage({ type: 'mf-bin', url: f.u });
      if (my !== token) return;
      if (!r || r.error) throw new Error((r && r.error) || 'Laden fehlgeschlagen');
      let type = (r.type || '').split(';')[0].trim().toLowerCase();
      const ext = (f.n.split('.').pop() || '').toLowerCase();
      if (!type || type === 'application/octet-stream' || type === 'application/x-forcedownload') {
        type = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' }[ext] || type;
      }
      const bin = atob(r.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      urls.push(url);
      body.replaceChildren();
      if (type.startsWith('image/') && !/heic|heif/.test(type + ext)) {
        const img = document.createElement('img');
        img.src = url; img.alt = f.n;
        img.addEventListener('click', () => { st.full = !st.full; applyView(); });
        body.appendChild(img);
        applyView();
      } else if (type === 'application/pdf') {
        const fr = document.createElement('iframe');
        fr.src = url; fr.title = f.n;
        body.appendChild(fr);
      } else {
        setHTML(body, `<div class="v-msg">Dieses Dateiformat (${esc(ext || type)}) kann hier nicht angezeigt werden.<br><a href="${esc(grade.href)}" target="_blank" rel="noopener">In Mebis öffnen</a></div>`);
      }
    } catch (err) {
      if (my !== token) return;
      setHTML(body, `<div class="v-msg">Konnte nicht geladen werden: ${esc(err.message || err)}<br>Bist du in der Lernplattform angemeldet?</div>`);
    }
  }
  return { open, close };
})();
