/* Logbuch: Auswertung und Anzeige einer Moodle-Datenbank (mod_data), in der SuS ihr
   Arbeitsverhalten dokumentieren. Die Einträge liegen nur im Arbeitsspeicher dieses Tabs
   (Variable cache) und werden NICHT gespeichert. Gespeichert wird nur die Einrichtung:
   Link, Name, Gruppe, Bedeutung der Felder. */
const Logbook = (() => {
  const cache = {};      // {cmid: {state:'load'|'ok'|'err', msg, data, at}}
  const ui = { cur: 0, sub: 'class', student: null, days: 0, onlyHints: false, sort: 'hints', only: '', q: '', open: {} };
  const DAY = 86400000;
  const low = s => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

  const QUIET = 10;      // ab so vielen Tagen Abstand zum neuesten Eintrag der Klasse gilt „lange kein Eintrag“
  const dayStart = ts => new Date(ts).setHours(0, 0, 0, 0);
  const daysAgo = ts => Math.max(0, Math.round((dayStart(Date.now()) - dayStart(ts)) / DAY));
  const matches = (name, toks) => { const k = norm(name); return toks.every(t => k.includes(t)); };
  const tokens = q => norm(q).split(' ').filter(Boolean);

  /* ---------- Bewertung von Antworten: 1 = gut … 0 = Problem, null = unklar ---------- */
  const RULES = [
    [/[😀😃😄😁😊🟢💚👍]|✅/u, 1], [/[🙂]/u, .75], [/[😐😕🟡💛🟠]/u, .5], [/[🙁😞😢😭😡🔴👎]|☹|❌/u, 0],
    [/zu (schnell|langsam|hastig)/, .25],
    [/gar nicht|überhaupt nicht|sehr (schlecht|schwach|langsam|wenig|unkonzentriert)|keine? (einzige|ergebnis)|nichts/, 0],
    [/weniger gut|nicht (so|sehr|besonders|ganz so) (gut|konzentriert|sicher)|eher (nicht|schlecht|wenig|langsam|unkonzentriert|nein|falsch|unsicher)|kaum|(zum )?gro(ß|ss)en? ?teil(s)? (falsch|nicht)|größtenteils (falsch|nicht)|meist(ens)? (falsch|nicht)/, .25],
    [/größtenteils|grösstenteils|überwiegend|meist(ens)?|gro(ß|ss)teil/, .75],
    [/teil(s|weise)|zum teil|mittel|okay|\bok\b|geht so|manch|einige|halbwegs|ausbaufähig|durchschnitt|befriedigend|ausreichend|gelb|mäßig|\bjein\b|so ?la ?la|nicht (ganz|immer|alles|vollständig|völlig)/, .5],
    [/unkonzentriert|abgelenkt|schlecht|schwach|langsam|unsicher|wenig|niedrig|gering|mangelhaft|selten/, .25],
    [/\bnein\b|falsch|nicht|\bkeine?\b|ungenügend|\brot\b|\bnie\b/, 0],
    [/sehr (gut|konzentriert|sicher|hoch|schnell)|super|perfekt|ausgezeichnet|voll(ständig|kommen)?|alles|\balle\b|immer|komplett|genau richtig|völlig/, 1],
    [/(größtenteils|überwiegend|meist(ens)?|gro(ß|ss)teil|eher|ziemlich|fast)/, .75],
    [/\bgut\b|zufrieden|konzentriert|angemessen|passend|zügig|schnell|hoch|oft|sicher/, .8],
    [/\bja\b|richtig|korrekt|verstanden|stimmt|grün/, 1]
  ];
  function autoScore(v) { const t = low(v); for (const [re, s] of RULES) if (re.test(t)) return s; return null; }
  const lvl = s => s === null || s === undefined ? 'n' : s >= .7 ? 'g' : s >= .4 ? 'm' : 's';

  /* ---------- Freitexte: Stellen, die man lesen sollte ---------- */
  const WORDS = /(nicht (?:ganz |so |richtig |wirklich |alles )?(?:verstanden|kapiert|geschafft|fertig|konzentrieren|gelungen)|versteh[a-zäöüß]* (?:es |das |ich )*nicht|schwierig[a-zäöüß]*|schwer[a-zäöüß]*|schwierigkeit[a-zäöüß]*|problem[a-zäöüß]*|hilfe|abgelenkt|laut\b|müde|unklar[a-zäöüß]*|verwirr[a-zäöüß]*|keine ahnung|keine zeit|zu wenig zeit|überfordert|langweilig|keine lust|frustrier[a-zäöüß]*|stress[a-zäöüß]*|angst|traurig|allein gelassen|einsam|streit[a-zäöüß]*|gemobbt|mobbing|unwohl)/gi;
  const NEG = /(kein\S*|nicht|ohne|wenig|gar nicht)\s+(?:gro(?:ß|ss)\S*\s+|so\s+|besonders\s+|mehr\s+|zu\s+|sehr\s+)?$/i;
  function findHints(text) {
    const out = [];
    for (const m of String(text).matchAll(WORDS)) {
      const neg = !/^(nicht|keine|versteh)/i.test(m[0]) && NEG.test(text.slice(Math.max(0, m.index - 28), m.index));
      if (!neg) out.push([m.index, m.index + m[0].length]);
    }
    return out;
  }
  function mark(text) {
    let out = '', p = 0;
    findHints(text).forEach(([a, b]) => { out += esc(text.slice(p, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>'; p = b; });
    return (out + esc(text.slice(p))).replace(/\n/g, '<br>');
  }

  /* ---------- Felder verstehen ---------- */
  // Kurze, lesbare Namen für Felder mit kryptischer Bezeichnung (änderbar unter „Felder einrichten“)
  const ALIAS = [[/von niemande[mn].*gestört/i, 'Nicht gestört worden'], [/niemande[mn].*gestört/i, 'Niemanden gestört'], [/konzentriert/i, 'Konzentration'],
    [/arbeitsauftr|aufgaben.*verstanden/i, 'Aufgaben verstanden'], [/hilfe.*(gesucht|geholt)/i, 'Hilfe geholt'], [/lernplattform.*leicht/i, 'Lernplattform'],
    [/gut gelungen/i, 'Gut gelungen'], [/besser machen/i, 'Besser machen']];
  const autoLabel = f => (ALIAS.find(([re]) => re.test(f.desc || '')) || [])[1] || f.name;
  const ROLE = { rate: 'Einschätzung', text: 'Freitext', info: 'Fach / Thema', klass: 'Klasse (Filter)', date: 'Datum', off: 'nicht anzeigen' };
  function values(data, i) {
    const f = data.fields[i];
    const seen = [...new Set(data.entries.flatMap(e => String(e.v[i] || '').split('##')).map(x => x.trim()).filter(Boolean))];
    return [...(f.options || []), ...seen.filter(x => !(f.options || []).includes(x))];
  }
  function autoRole(data, i) {
    const f = data.fields[i], vals = values(data, i);
    if (f.kind === 'date' || (/datum|\btag\b/i.test(f.name) && vals.length && vals.every(v => data.dates[v]))) return 'date';
    if (f.kind === 'file') return 'off';
    if (f.kind === 'area') return 'text';
    if (/^(klasse|gruppe|lerngruppe)/i.test(f.name) && vals.length <= 60) return 'klass';
    const isInfo = /fach|thema|themen|inhalt|titel|lernbereich|kapitel|kurs|lehrkraft|raum/i.test(f.name) && !/verst|einsch|zufrieden|konzentr/i.test(f.name);
    if (isInfo) return 'info';
    const closed = f.kind === 'choice' || (f.options || []).length > 1;
    if (vals.length > 1 && vals.length <= 11) {
      const known = vals.filter(v => autoScore(v) !== null).length;
      const nums = vals.every(v => /^\d{1,2}([.,]\d+)?$/.test(v));
      if (nums || (known / vals.length >= .6 && (closed || vals.every(v => v.length < 40)))) return 'rate';
    }
    return closed ? 'info' : 'text';
  }
  // Auswertung zwischenspeichern: neu rechnen nur bei neuen Einträgen oder geänderter Einrichtung
  function model(book) {
    const c = cache[book.cmid];
    if (!c || !c.data) return null;
    const key = JSON.stringify([c.at, c.data.entries.length, book.roles, book.scores, book.labels]);
    if (c.modelKey !== key) { c.model = buildModel(c, book); c.modelKey = key; }
    return c.model;
  }
  function buildModel(c, book) {
    const data = c.data, roles = book.roles || {}, scores = book.scores || {};
    const fields = data.fields.map((f, i) => {
      const role = roles[f.name] || autoRole(data, i), vals = values(data, i), map = {}, unsure = [];
      if (role === 'rate') {
        const nums = vals.length > 1 && vals.every(v => /^\d{1,2}([.,]\d+)?$/.test(v));
        const n = vals.map(v => parseFloat(String(v).replace(',', '.')));
        const mn = Math.min(...n), mx = Math.max(...n);
        vals.forEach((v, k) => {
          const own = scores[f.name] && scores[f.name][v];
          const s = own !== undefined ? own : nums ? (n[k] - mn) / ((mx - mn) || 1) : autoScore(v);
          map[v] = s;
          if (own === undefined && (s === null || nums)) unsure.push(v);
        });
      }
      return { ...f, i, role, vals, map, unsure, label: (book.labels || {})[f.name] || autoLabel(f) };
    });
    const by = r => fields.filter(f => f.role === r);
    const rate = by('rate'), text = by('text'), info = [...by('klass'), ...by('info')], dateF = by('date')[0];
    const entries = data.entries.map(e => {
      const own = dateF && data.dates[e.v[dateF.i]];
      const sc = rate.map(f => {
        const xs = String(e.v[f.i] || '').split('##').map(x => f.map[x.trim()]).filter(x => typeof x === 'number');
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
      });
      const ok = sc.filter(x => x !== null);
      const hints = text.reduce((n, f) => n + findHints(e.v[f.i] || '').length, 0);
      return { ...e, at: own || e.added || 0, sc, mean: ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null, hints };
    });
    fixDates(entries, e => dateF ? data.dates[e.v[dateF.i]] : 0);
    entries.sort((a, b) => a.at - b.at || a.rid - b.rid);
    return { data, fields, rate, text, info, entries, klass: by('klass')[0] || null, subject: info.find(f => /fach/i.test(f.name)) || null };
  }

  // Vertippte Datumsangaben (Zukunft oder falsches Jahr) würden alle Abstände verfälschen.
  // Eintragsnummern steigen mit der Zeit, darum liefern die Nachbareinträge das ungefähre Datum.
  function fixDates(entries, ownOf) {
    const limit = dayStart(Date.now()) + 2 * DAY - 1;            // bis einschließlich morgen
    const byRid = entries.filter(e => e.rid).sort((a, b) => a.rid - b.rid);
    const sane = byRid.filter(e => e.at && e.at <= limit);
    let k = 0;
    const plan = [];
    byRid.forEach(e => {
      while (k < sane.length && sane[k].rid < e.rid) k++;
      const near = sane.slice(Math.max(0, k - 5), k + 6).filter(x => x !== e).map(x => x.at).sort((a, b) => a - b);
      const est = e.added || near[Math.floor(near.length / 2)] || 0;
      const own = ownOf(e);
      if (own && (own > limit || (est && (e.added || near.length >= 4) && Math.abs(own - est) > 200 * DAY))) plan.push([e, own, est]);
    });
    plan.forEach(([e, own, est]) => { e.badDate = own; e.at = Math.min(est || Date.now(), Date.now()); });
  }

  /* ---------- je Schüler:in zusammenfassen ---------- */
  const avg = xs => { const v = xs.filter(x => x !== null && x !== undefined); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const inGroup = (list, name) => {
    const k = norm(name), toks = k.split(' ').filter(t => t.length > 1);
    return list.some(m => norm(m) === k || (toks.length > 0 && toks.every(t => norm(m).split(' ').includes(t))));
  };
  function summarize(m, book, opt = ui) {
    const group = book.groupName && m.data.groups[book.groupName];
    let es = m.entries;
    if (group) { const ok = {}; es = es.filter(e => ok[e.name] ??= inGroup(group, e.raw || e.name)); }
    if (m.klass && book.klass) es = es.filter(e => e.v[m.klass.i] === book.klass);
    const newest = es.length ? es[es.length - 1].at : 0;
    const lastOf = new Map();
    es.forEach(e => lastOf.set(e.name, e.at));                   // aufsteigend sortiert: der letzte gewinnt
    const isQuiet = name => newest - lastOf.get(name) >= QUIET * DAY;
    const quiet = [...lastOf.keys()].filter(isQuiet).length;
    // Wer lange nichts eingetragen hat, fiele beim Zeitraumfilter gerade heraus
    if (opt.days && !ignoresDays(opt)) es = es.filter(e => e.at >= Date.now() - opt.days * DAY);
    const map = new Map();
    es.forEach(e => { if (!map.has(e.name)) map.set(e.name, []); map.get(e.name).push(e); });
    const students = [...map].map(([name, list]) => {
      const sig = [], last3 = list.slice(-3), prev = list.slice(0, -3).slice(-5);
      const weak = m.rate.filter((f, k) => { const n = last3.filter(e => lvl(e.sc[k]) === 's').length; return n >= 2 || (n === 1 && list.length === 1); });
      if (weak.length) sig.push({ w: 2 + weak.length, weak: true, t: 'zuletzt schwach: ' + weak.map(f => f.label).join(', ') });
      if (prev.length >= 2 && last3.length === 3) {
        const d = avg(last3.map(e => e.mean)) - avg(prev.map(e => e.mean));
        if (d <= -.2) sig.push({ w: 2, t: 'Einschätzung sinkt' });
        else if (d >= .2) sig.push({ w: 0, good: true, t: 'Einschätzung steigt' });
      }
      if (isQuiet(name)) sig.push({ w: 2, t: `seit ${daysAgo(lastOf.get(name))} Tagen kein Eintrag` });
      const h = last3.filter(e => e.hints).length;
      if (h) sig.push({ w: 1, t: `${h} Freitext${h > 1 ? 'e' : ''} lesen` });
      return { name, list, sig, last: lastOf.get(name), quiet: isQuiet(name), weight: sig.reduce((a, s) => a + s.w, 0), mean: avg(list.map(e => e.mean)),
        per: m.rate.map((f, k) => avg(list.map(e => e.sc[k]))), fresh: list.filter(e => e.rid > (book.prevRid || Infinity)).length };
    });
    const last = n => n.replace(/,.*/, '').trim().split(' ').pop();
    const byName = (a, b) => a.name.includes(',') ? collator.compare(a.name, b.name) : collator.compare(last(a.name), last(b.name)) || collator.compare(a.name, b.name);
    students.sort((a, b) => opt.sort === 'last' ? dayStart(a.last) - dayStart(b.last) || byName(a, b) : opt.sort === 'hints' ? b.weight - a.weight || byName(a, b) : byName(a, b));
    const missing = group ? group.filter(g => !students.some(s => inGroup([g], s.name))) : [];
    const toks = tokens(opt.q || '');
    const shown = students.filter(s => (!toks.length || matches(s.name, toks)) && (opt.only === 'need' ? s.weight >= 2 : opt.only === 'quiet' ? s.quiet : true));
    return { students, shown, entries: es, missing, quiet, need: students.filter(s => s.weight >= 2).length, toks };
  }
  const ignoresDays = opt => opt.sort === 'last' || opt.only === 'quiet';

  /* ---------- Anzeige ---------- */
  const dayFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' }), dayCache = {};
  const fullFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const day = ts => ts ? (dayCache[ts] ??= Math.abs(Date.now() - ts) > 300 * DAY ? fullFmt.format(ts) : dayFmt.format(ts)) : '–';
  const chip = (f, e, k) => { const v = String(e.v[f.i] || '').replace(/##/g, ', '); return v ? `<span class="lg-chip l-${lvl(e.sc[k])}" title="${esc(f.desc)}"><i>${esc(f.label)}</i>${esc(v)}</span>` : ''; };
  const dots = (m, s, k) => `<span class="lg-dots">${s.list.slice(m.rate.length > 5 ? -5 : -8).map(e => `<span class="l-${lvl(e.sc[k])}" title="${esc(day(e.at) + ': ' + (e.v[m.rate[k].i] || 'keine Angabe'))}"></span>`).join('')}</span>`;
  const sigs = (s, max = 99) => s.sig.slice(0, max).map(x => `<span class="pill ${x.good ? 'done' : x.weak ? 'open' : x.w === 2 ? 'fail' : 'new'}">${esc(x.t)}</span>`).join(' ') + (s.sig.length > max ? ` <span class="sub">+${s.sig.length - max} weitere</span>` : '');
  const infoLine = (m, e) => m.info.map(f => e.v[f.i]).filter(Boolean).map(x => esc(String(x).replace(/##/g, ', '))).join(' · ');

  function entryCard(m, e, book, withName) {
    const texts = m.text.map(f => e.v[f.i] ? `<div class="lg-text"><i title="${esc(f.desc)}">${esc(f.label)}</i>${mark(e.v[f.i])}</div>` : '').join('');
    return `<div class="lg-entry l-${lvl(e.mean)}">
      <div class="lg-ehead"><strong>${withName ? `<button class="link" data-lb="student" data-name="${esc(e.name)}">${esc(e.name)}</button>` : esc(day(e.at))}</strong>
        <span>${withName ? esc(day(e.at)) + ' · ' : ''}${infoLine(m, e)}</span>
        ${e.rid > (book.prevRid || Infinity) ? '<span class="pill new">neu</span>' : ''}${e.badDate ? `<span class="pill fail" title="Dieses Datum kann nicht stimmen. Der Eintrag ist nach seiner Reihenfolge einsortiert, das Datum oben ist geschätzt.">eingetragenes Datum: ${esc(fullFmt.format(e.badDate))}</span>` : ''}</div>
      <div class="lg-chips">${m.rate.map((f, k) => chip(f, e, k)).join('')}</div>${texts}</div>`;
  }

  function classView(m, sum) {
    if (!sum.students.length) return '<div class="empty">Keine Einträge in diesem Zeitraum bzw. dieser Gruppe.</div>';
    const weak = m.rate.map((f, k) => ({ f, a: avg(sum.entries.map(e => e.sc[k])), n: sum.entries.filter(e => lvl(e.sc[k]) === 's').length }));
    const top = `<div class="lg-kpis">
      <div class="card"><b>${sum.students.length}</b> SuS mit Einträgen<span class="sub">${sum.entries.length} Einträge insgesamt</span></div>
      <button class="card ${ui.only === 'need' ? 'on' : ''}" data-lb="only" data-k="need" title="Nur diese SuS zeigen"><b>${sum.need}</b> SuS mit Gesprächsanlass<span class="sub">schwach, sinkend oder länger ohne Eintrag</span></button>
      <button class="card ${ui.only === 'quiet' ? 'on' : ''}" data-lb="only" data-k="quiet" title="Nur diese SuS zeigen"><b>${sum.quiet}</b> SuS lange ohne Eintrag<span class="sub">mindestens ${QUIET} Tage hinter dem neuesten Eintrag</span></button>
      </div>
      <details class="card lg-avg" data-open="avg" ${ui.open.avg === false ? '' : 'open'}><summary>So schätzt sich die Klasse ein</summary><div>${weak.map(w => `<div class="lg-bar" title="${esc(w.f.desc)}"><span>${esc(w.f.label)}</span><span class="bar"><span class="b-${lvl(w.a)}" style="width:${Math.max(3, Math.round((w.a ?? 0) * 100))}%"></span></span><small>${w.n}-mal schwach</small></div>`).join('')}</div></details>`;
    const rows = sum.shown.map(s => `<tr data-lb="student" data-name="${esc(s.name)}">
      <td class="n"><button class="link" data-lb="student" data-name="${esc(s.name)}">${esc(s.name)}</button>${s.fresh ? ` <span class="pill new">${s.fresh} neu</span>` : ''}<div class="sub">${s.list.length} Einträge, zuletzt ${esc(day(s.list[s.list.length - 1].at))}</div></td><td class="lg-sig">${sigs(s, 3)}</td>
      ${m.rate.map((f, k) => `<td>${dots(m, s, k)}</td>`).join('')}</tr>`).join('');
    const wrong = sum.entries.filter(e => e.badDate);
    const active = ui.only || sum.toks.length ? `<p class="hint">Gezeigt: ${sum.shown.length} von ${sum.students.length} SuS${ui.only ? ` (${ui.only === 'quiet' ? 'lange ohne Eintrag' : 'mit Gesprächsanlass'})` : ''}. <button class="link" data-lb="all">Alle anzeigen</button></p>` : '';
    if (!sum.shown.length) return top + active + '<div class="empty">Niemand passt zu dieser Auswahl.</div>';
    return top + active + `<div class="tablewrap"><table class="lg-table"><thead><tr><th>Name</th><th>Hinweise</th>${m.rate.map(f => `<th title="${esc(f.desc)}">${esc(f.label)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
      <p class="hint">Punkte: die letzten ${m.rate.length > 5 ? 5 : 8} Einträge, rechts der neueste. <span class="lg-dots"><span class="l-g"></span></span> gut <span class="lg-dots"><span class="l-m"></span></span> mittel <span class="lg-dots"><span class="l-s"></span></span> schwach <span class="lg-dots"><span class="l-n"></span></span> keine Angabe. Die Balken zeigen Mittelwerte der Selbsteinschätzung, keine Leistung.</p>
      ${wrong.length ? `<p class="hint"><strong>Unmögliches Datum eingetragen:</strong> ${wrong.slice(-8).reverse().map(e => `<button class="link" data-lb="student" data-name="${esc(e.name)}">${esc(e.name)}</button> (${esc(fullFmt.format(e.badDate))})`).join(', ')}${wrong.length > 8 ? ` und ${wrong.length - 8} weitere` : ''}. Diese Einträge sind nach ihrer Reihenfolge einsortiert.</p>` : ''}
      ${sum.missing.length ? `<p class="hint"><strong>In der Gruppe, aber ohne Eintrag im Zeitraum:</strong> ${sum.missing.map(esc).join('; ')} (kann auch Lehrkräfte enthalten)</p>` : ''}`;
  }

  function trend(s) {
    const pts = s.list.map((e, i) => [i, e.mean]).filter(p => p[1] !== null);
    if (pts.length < 2) return '';
    const W = 640, H = 120, x = i => 28 + i * (W - 40) / Math.max(1, s.list.length - 1), y = v => 10 + (1 - v) * (H - 34);
    return `<svg class="lg-trend" viewBox="0 0 ${W} ${H}" role="img" aria-label="Verlauf der mittleren Selbsteinschätzung">
      <rect x="20" y="${y(1)}" width="${W - 24}" height="${y(.7) - y(1)}" class="z-g"/><rect x="20" y="${y(.7)}" width="${W - 24}" height="${y(.4) - y(.7)}" class="z-m"/><rect x="20" y="${y(.4)}" width="${W - 24}" height="${y(0) - y(.4)}" class="z-s"/>
      <polyline points="${pts.map(p => x(p[0]).toFixed(1) + ',' + y(p[1]).toFixed(1)).join(' ')}"/>
      ${pts.map(p => `<circle cx="${x(p[0]).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="4" class="l-${lvl(p[1])}"><title>${esc(day(s.list[p[0]].at))}</title></circle>`).join('')}
      <text x="24" y="${H - 5}">${esc(day(s.list[0].at))}</text><text x="${W - 8}" y="${H - 5}" text-anchor="end">${esc(day(s.list[s.list.length - 1].at))}</text></svg>`;
  }

  function studentView(m, sum, book) {
    if (!sum.students.some(s => s.name === ui.student)) sum = summarize(m, { ...book, klass: '', groupName: '' }, { sort: ui.sort });   // z. B. aus der Suche, andere Klasse
    const order = sum.shown.some(s => s.name === ui.student) ? sum.shown : sum.students;
    const i = order.findIndex(s => s.name === ui.student);
    if (i < 0) return `<div class="empty">Für ${esc(ui.student)} gibt es in diesem Zeitraum keine Einträge.<br><button data-lb="back">← Überblick</button></div>`;
    const s = order[i], prev = order[i - 1], next = order[i + 1];
    const heat = `<div class="tablewrap"><table class="lg-heat"><thead><tr><th></th>${s.list.map(e => `<th>${esc(day(e.at).replace(/^\S+ /, ''))}</th>`).join('')}</tr></thead><tbody>${m.rate.map((f, k) =>
      `<tr><th title="${esc(f.desc)}">${esc(f.label)}</th>${s.list.map(e => `<td class="l-${lvl(e.sc[k])}" title="${esc(e.v[f.i] || 'keine Angabe')}">${esc(String(e.v[f.i] || '–').replace(/##/g, ', '))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    let subj = '';
    if (m.subject) {
      const g = {};
      s.list.forEach(e => { const f = e.v[m.subject.i]; if (f) (g[f] = g[f] || []).push(e); });
      const ks = Object.keys(g);
      if (ks.length > 1 && ks.length <= 15) subj = `<div class="card"><h3>Nach ${esc(m.subject.name)}</h3>${ks.map(k => ({ k, n: g[k].length, a: avg(g[k].map(e => e.mean)) })).sort((a, b) => (a.a ?? 2) - (b.a ?? 2)).map(r =>
        `<div class="lg-bar"><span>${esc(r.k)} <small>(${r.n})</small></span><span class="bar"><span class="b-${lvl(r.a)}" style="width:${Math.max(4, Math.round((r.a ?? 0) * 100))}%"></span></span></div>`).join('')}</div>`;
    }
    return `<div class="toolbar lg-noprint"><button data-lb="back">← Überblick</button>
        <button data-lb="student" data-name="${esc(prev ? prev.name : '')}" ${prev ? '' : 'disabled'}>‹ vorherige:r</button>
        <button data-lb="student" data-name="${esc(next ? next.name : '')}" ${next ? '' : 'disabled'}>nächste:r ›</button>
        <button data-lb="print">Gesprächsblatt drucken</button></div>
      <h2 class="lg-name">${esc(s.name)}</h2>
      <p class="sub">${s.list.length} Einträge · zuletzt ${esc(day(s.list[s.list.length - 1].at))} ${sigs(s)}</p>
      ${m.rate.length ? `<div class="lg-two"><div class="card"><h3>Verlauf der Selbsteinschätzung</h3>${trend(s) || '<p class="hint">Ab zwei Einträgen erscheint hier der Verlauf.</p>'}</div>${subj}</div>${heat}` : ''}
      ${m.text.length ? `<div class="lg-two">${m.text.map(f => `<div class="card"><h3 title="${esc(f.desc)}">${esc(f.label)}</h3>${s.list.filter(e => e.v[f.i]).slice(-8).reverse().map(e => `<p class="lg-quote"><small>${esc(day(e.at))}</small>${mark(e.v[f.i])}</p>`).join('') || '<p class="hint">keine Antworten</p>'}</div>`).join('')}</div>` : ''}
      <h3>Alle Einträge, neueste zuerst</h3>${s.list.slice().reverse().map(e => entryCard(m, e, book)).join('')}`;
  }

  function textView(m, sum, book) {
    const names = new Set(sum.shown.map(s => s.name));
    const all = sum.entries.filter(e => names.has(e.name) && m.text.some(f => e.v[f.i])), list = (ui.onlyHints ? all.filter(e => e.hints) : all).slice().reverse();
    return `<div class="toolbar"><label><input type="checkbox" data-lb="hints" ${ui.onlyHints ? 'checked' : ''}> nur Texte mit Hinweiswörtern (${all.filter(e => e.hints).length})</label>
      <span class="hint">Markiert werden Wörter wie „schwer“, „abgelenkt“ oder „nicht verstanden“. Das ersetzt das Lesen nicht.</span></div>
      ${list.slice(0, 200).map(e => entryCard(m, e, book, true)).join('') || '<div class="empty">Keine Freitexte gefunden.</div>'}${list.length > 200 ? '<p class="hint">Es werden die neuesten 200 gezeigt.</p>' : ''}`;
  }

  const STEPS = [[1, 'sehr gut'], [.75, 'gut'], [.5, 'mittel'], [.25, 'schwach'], [0, 'Problem']];
  function setupView(m) {
    const near = s => STEPS.reduce((a, b) => Math.abs(b[0] - s) < Math.abs(a[0] - s) ? b : a)[0];
    return `<div class="card section"><h2>Felder einrichten</h2><p class="hint">Die Erweiterung hat die Bedeutung der Felder geraten. Prüfe sie einmal. Gelb markierte Antworten konnte sie nicht sicher einordnen.</p>
      ${m.fields.map(f => `<div class="lg-field"><div class="lg-fhead"><div><strong>${esc(f.name)}</strong><div class="sub">${esc(f.desc)}</div></div><label class="hint">Anzeigename <input data-lb="label" data-f="${esc(f.name)}" value="${esc(f.label)}"></label><select data-lb="role" data-f="${esc(f.name)}">${Object.entries(ROLE).map(([k, l]) => `<option value="${k}" ${k === f.role ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        ${f.role === 'rate' ? `<div class="lg-opts">${f.vals.slice(0, 15).map(v => `<label class="${f.unsure.includes(v) ? 'unsure' : ''}">${esc(v)} <select data-lb="score" data-f="${esc(f.name)}" data-v="${esc(v)}">${f.map[v] === null ? '<option selected disabled>bitte wählen</option>' : ''}${STEPS.map(([s, l]) => `<option value="${s}" ${f.map[v] !== null && near(f.map[v]) === s ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`).join('')}</div>` : ''}</div>`).join('')}
      <button data-lb="reset">Wieder automatisch erkennen</button></div>`;
  }

  /* ---------- Vorlagen für die Moodle-Datenbank ---------- */
  function templates(m) {
    const tag = f => `[[${f.name}]]`, dateF = m.fields.find(f => f.role === 'date'), when = dateF ? tag(dateF) : '##timeadded##';
    const rates = m.rate.map(f => `    <span class="lb-r"><i>${esc(f.label)}</i> <b class="lb-v">${tag(f)}</b></span>`).join('\n');
    const texts = m.text.map(f => `    <div class="lb-t"><i>${esc(f.label)}</i> <div class="lb-tx">${tag(f)}</div></div>`).join('\n');
    const info = m.info.map((f, i) => `<span class="${i ? 'lb-th' : 'lb-fach'}">${tag(f)}</span>`).join(' ');
    const other = m.fields.filter(f => f.kind === 'file').map(f => `    <div class="lb-t"><i>${esc(f.label)}</i> <div class="lb-tx">${tag(f)}</div></div>`).join('\n');
    const card = (cls, act) => `<div class="lb-card ${cls} ##approvalstatusclass##">
  <div class="lb-head">
    <span class="lb-who">##user##</span>
    <span class="lb-date">${when}</span>
    <span class="lb-info">${info}</span>
    <span class="lb-state">##approvalstatus##</span>
    <span class="lb-act">${act}</span>
  </div>
  <div class="lb-rates">
${rates}
  </div>
  <div class="lb-texts">
${texts}${other ? '\n' + other : ''}
  </div>
</div>`;
    // Listenansicht: eine Zeile je Eintrag, Beschriftung nur einmal im Kopf. Bewusst keine <table>:
    // Der Text-Editor von Mebis zerlegt Tabellen, die über Kopf-, Zeilen- und Fußvorlage verteilt sind.
    // Jeder Block ist deshalb in sich geschlossen; gleiche Spaltenbreiten sorgen für die Ausrichtung.
    // Die Aufteilung steht direkt an den Elementen: Mebis speichert die CSS-Vorlage bis zu 10 Minuten
    // zwischen, und ein <style>-Block im Kopf wird vom Editor entfernt.
    const files = m.fields.filter(f => f.kind === 'file'), wide = [...m.info.filter(f => f !== m.klass), ...m.text, ...files];
    const cols = `140px ${m.klass ? '42px ' : ''}68px ${m.rate.length ? `repeat(${m.rate.length},34px) ` : ''}${wide.length ? `repeat(${wide.length},minmax(0,1fr)) ` : ''}108px`;
    const grid = `display: grid; grid-template-columns: ${cols}; min-width: ${360 + 34 * m.rate.length + 140 * wide.length}px; border: 1px solid #dfe5eb; line-height: 1.25; white-space: nowrap;`;
    const cut = 'overflow: hidden; text-overflow: ellipsis; padding: 4px 6px;';
    const listCss = `#data-listview-content{overflow-x:auto}
.lb-top,.lb-line{display:grid;grid-template-columns:${cols};min-width:${360 + 34 * m.rate.length + 140 * wide.length}px;box-sizing:border-box;color:#1d2733;font-size:.85rem;line-height:1.25;border:1px solid #dfe5eb}
.lb-line{border-top-width:0!important}
.lb-top{align-items:end;background:#f3f7fb;border-width:1px 1px 2px;border-bottom-color:#b6c8dc;font-size:.78rem;font-weight:700}
.lb-top>div{padding:4px 6px}
.lb-top>.lb-up{writing-mode:vertical-rl;transform:rotate(180deg);justify-self:center;padding:4px 0;white-space:nowrap;font-weight:600}
.lb-line{align-items:stretch;background:#fff}
.lb-line>div{padding:4px 6px;border-left:1px solid #eef1f4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lb-line>div p{display:inline;margin:0}
.lb-line>.lb-c{padding:3px 0;text-align:center;font-size:1rem}
.lb-line>.lb-act{padding:2px;text-align:right;overflow:visible}
.lb-line>.lb-act a,.lb-line>.lb-act i,.lb-line>.lb-act img{margin:0!important;padding:0 2px!important;min-width:0;font-size:.85rem}
.lb-c.lb-g{background:#dff3e6}
.lb-c.lb-m{background:#fdf0cf}
.lb-c.lb-s{background:#f8cfca}
.lb-link{cursor:pointer}
.lb-link:hover>div:not(.lb-c){background:#eaf2fa}
.lb-end{padding:6px;color:#57606a;font-size:.8rem}`;
    const listHead = `<div class="lb-top" style="${grid} align-items: end; background-color: #f3f7fb; font-size: 0.78rem; font-weight: bold;">
<div style="${cut}">Name</div>
${m.klass ? `<div style="${cut}">Kl.</div>\n` : ''}<div style="${cut}">Datum</div>
${[...m.rate.map(f => `<div class="lb-up" style="writing-mode: vertical-rl; transform: rotate(180deg); justify-self: center; padding: 4px 0;">${esc(f.label)}</div>`), ...wide.map(f => `<div style="${cut}">${esc(f.label)}</div>`)].join('\n')}
<div style="${cut}">Aktion</div>
</div>`;
    const listRow = `<div class="lb-row lb-line ##approvalstatusclass##" style="${grid} font-size: 0.85rem;">
<div class="lb-who" style="${cut}">##user##</div>
${m.klass ? `<div style="${cut}">${tag(m.klass)}</div>\n` : ''}<div class="lb-date" style="${cut}">${when}</div>
${[...m.rate.map(f => `<div class="lb-c" style="text-align: center; padding: 3px 0;" title="${esc(f.label)}">${tag(f)}</div>`), ...wide.map(f => `<div class="lb-x" style="${cut}">${tag(f)}</div>`)].join('\n')}
<div class="lb-act" style="text-align: right;">##more## ##edit## ##delete## ##approve## ##disapprove## ##approvalstatus##</div>
</div>`;
    const levels = {};
    m.rate.forEach(f => { const o = levels[low(f.label)] = {}; Object.entries(f.map).forEach(([v, s]) => { if (s !== null) o[low(v)] = lvl(s); }); });
    const css = listCss + `
.lb-card{border:1px solid #d0d7de;border-left:6px solid #b6c8dc;border-radius:10px;background:#fff;color:#1d2733;overflow:hidden}
.lb-card.lb-all-g{border-left-color:#2e9e5b}
.lb-card.lb-all-m{border-left-color:#e0a100}
.lb-card.lb-all-s{border-left-color:#c0392b}
.lb-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;padding:8px 14px;background:#f3f7fb}
.lb-who{font-weight:700}
.lb-date{color:#57606a;font-size:.85rem}
.lb-info{flex:1 1 60px}
.lb-state{font-size:.85rem}
.lb-fach{font-weight:700;color:#1f5f8b}
.lb-act{margin-left:auto;white-space:nowrap}
.lb-rates{display:flex;flex-wrap:wrap;gap:6px;padding:10px 14px 4px}
.lb-r{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 12px;background:#eef1f4;font-size:.88rem}
.lb-r i,.lb-t i{font-style:normal;color:#57606a;font-size:.8rem}
.lb-r.lb-g{background:#dff3e6;color:#17613a}
.lb-r.lb-m{background:#fdf0cf;color:#6f4e00}
.lb-r.lb-s{background:#fbe0dd;color:#8f2318}
.lb-r.lb-g i,.lb-r.lb-m i,.lb-r.lb-s i{color:inherit}
.lb-texts{padding:4px 14px 10px;display:grid;gap:6px}
.lb-tx p{margin:0 0 4px}
.lb-one{max-width:860px;margin:10px 0}
.lb-one .lb-head{font-size:1.05rem;padding:12px 16px}
.lb-one .lb-t{border-top:1px solid #e1e6eb;padding-top:8px}
.lb-hide{display:none!important}`;
    const js = `(function () {
  // Farbe je Feld und Antwort: g = gut, m = mittel, s = schwach
  var L = ${JSON.stringify(levels, null, 1).replace(/\n\s*/g, ' ')};
  function t(e) { return (e ? e.textContent : '').toLowerCase().replace(/\\s+/g, ' ').trim(); }
  function run() {
    // Listenansicht: Smileys einfärben, Datum kürzen, Klick in die Zeile öffnet die Einzelansicht
    var M = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
    document.querySelectorAll('.lb-row').forEach(function (row) {
      row.querySelectorAll('.lb-c').forEach(function (c) {
        var l = (L[(c.getAttribute('title') || '').toLowerCase()] || {})[t(c)];
        if (l) c.classList.add('lb-' + l);
      });
      var d = row.querySelector('.lb-date'), x = /(\\d+)\\. (\\S+) \\d\\d(\\d\\d)/.exec(t(d)), k = x ? M.indexOf(x[2]) : -1;
      if (k >= 0) { d.title = d.textContent.trim(); d.textContent = ('0' + x[1]).slice(-2) + '.' + ('0' + (k + 1)).slice(-2) + '.' + x[3]; }
      row.querySelectorAll('.lb-x').forEach(function (c) {
        c.title = c.textContent.trim();
      });
      // Link der Lupe; Löschen und Freigeben haben ähnliche Adressen und sind ausgeschlossen
      var more = row.querySelector('.lb-act a[href*="/mod/data/view.php"][href*="rid="]:not([href*="delete="]):not([href*="approve="])');
      if (!more) return;
      var who = row.querySelector('.lb-who a');
      if (who) { who.href = more.href; who.title = 'Einzelansicht öffnen'; }
      row.classList.add('lb-link');
      row.addEventListener('click', function (e) {
        if (e.target.closest('a, button, input, .lb-act') || String(window.getSelection())) return;
        if (e.ctrlKey || e.metaKey) window.open(more.href); else window.location.href = more.href;
      });
    });
    // Einzelansicht
    document.querySelectorAll('.lb-card').forEach(function (c) {
      var n = 0, sum = 0;
      c.querySelectorAll('.lb-r').forEach(function (r) {
        var v = t(r.querySelector('.lb-v')), l = (L[t(r.querySelector('i'))] || {})[v];
        if (!v) r.classList.add('lb-hide');
        if (l) { r.classList.add('lb-' + l); n++; sum += { g: 2, m: 1, s: 0 }[l]; }
      });
      if (n) c.classList.add('lb-all-' + (sum / n >= 1.4 ? 'g' : sum / n >= 0.8 ? 'm' : 's'));
      c.querySelectorAll('.lb-t').forEach(function (b) {
        var x = b.querySelector('.lb-tx');
        if (!t(x) && !x.querySelector('img, a')) b.classList.add('lb-hide');
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();`;
    return [
      ['Listenansicht · Kopfzeile', listHead],
      ['Listenansicht · Wiederholter Eintrag', listRow],
      ['Listenansicht · Fußzeile', '<div class="lb-end">Ende der Liste</div>'],
      ['Einzelansicht', card('lb-one', '##edit## ##delete## ##approve## ##disapprove##')],
      ['CSS-Vorlage', css],
      ['JavaScript-Vorlage', js]
    ];
  }
  function templateView(m) {
    const ts = templates(m);
    return `<details class="card section" id="lg-adv" data-open="tpl" ${ui.open.tpl ? 'open' : ''}><summary><strong>Erweitert: Logbuch in Mebis einrichten</strong><span class="sub">Nur nötig, wenn ein Logbuch neu angelegt wird oder dieses Tool meldet, dass die Vorlage nicht passt.</span></summary>
      <p>Damit das Tool Namen und Antworten sicher zusammen auslesen kann, braucht die Datenbank in Mebis eine passende Listenansicht. Die Blöcke unten erzeugen sie, passend zu den Feldern dieses Logbuchs. Das macht einmal eine Lehrkraft mit Bearbeitungsrechten im Kurs, danach gilt es für alle. Geändert wird nur das Aussehen, keine Einträge.</p>
      <ol><li>Zur Sicherheit in der Datenbank die bisherigen Vorlagen als Vorlagensatz exportieren.</li>
        <li>In der Datenbank „Vorlagen“ öffnen und oben die jeweilige Vorlage wählen.</li>
        <li>Dort den Haken für den Text-Editor entfernen oder im Editor die Quellcode-Ansicht öffnen, damit der Code nicht als Text eingefügt wird.</li>
        <li>Den ganzen Inhalt des Feldes durch den Block unten ersetzen und speichern. Alle sechs Blöcke übertragen.</li>
        <li>Die Datenbank mit Strg + F5 neu laden.</li></ol>
      <h3>Vorschau</h3><div id="lg-prev"></div>
      ${ts.map(([t, c], i) => `<div class="lg-tpl"><div class="lg-fhead"><strong>${i + 1}. ${esc(t)}</strong><button class="primary" data-lb="copy" data-i="${i}">Kopieren</button></div><textarea readonly spellcheck="false" rows="${Math.min(8, c.split('\n').length + 1)}">${esc(c)}</textarea></div>`).join('')}</details>`;
  }
  // Vorschau abgeschottet zeichnen, damit sich die Formate nicht mischen
  function drawPreview() {
    const box = document.querySelector('#lg-prev'), book = S.logbooks[ui.cur], m = book && model(book);
    if (!box || !m) return;
    const T = templates(m), sample = m.entries.slice(-4).reverse();
    const root = box.attachShadow({ mode: 'open' });
    const css = document.createElement('style');
    css.textContent = T[4][1];
    root.replaceChildren(css, ...safeNodes(T[0][1] + sample.map((e, n) => {
      let h = T[1][1];
      m.fields.forEach(f => { const v = m.data.dates[e.v[f.i]] ? new Date(m.data.dates[e.v[f.i]]).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' }) : String(e.v[f.i] || '').replace(/##/g, ', '); h = h.split(`[[${f.name}]]`).join(esc(v)); });
      return h.replace('##user##', ['Anna Muster', 'Ben Beispiel', 'Clara Test', 'David Probe'][n]).replace('##timeadded##', esc(fmt(e.at))).replace(/##\w+##/g, '');
    }).join('') + T[2][1]));
    root.querySelectorAll('.lb-row').forEach((row, n) => {
      row.querySelectorAll('.lb-c').forEach((c, k) => { const l = lvl(sample[n].sc[k]); if (l !== 'n') c.classList.add('lb-' + l); });
    });
  }

  function usefulGroups(data) {
    if (!data.cacheGroups) {
      const people = [...new Set(data.entries.map(e => e.name))].map(n => norm(n));
      data.cacheGroups = Object.keys(data.groups).filter(g => {
        const set = new Set(data.groups[g].map(x => norm(x)));
        let k = 0;
        for (const n of people) if (set.has(n) && ++k > 1) return true;
        return false;
      }).sort(collator.compare);
    }
    return data.cacheGroups;
  }

  function render() {
    const books = S.logbooks || [];
    if (!books.length) return `<div class="empty"><p>Noch kein Logbuch hinterlegt.</p><p>Kopiere den Link des Kurses, in dem das Logbuch liegt. Die Erweiterung findet es dann selbst.</p>${addForm()}</div>`;
    if (ui.cur >= books.length) ui.cur = 0;
    const book = books[ui.cur], c = cache[book.cmid];
    if (!c) { fetchBook(book); }
    const m = c && c.data ? model(book) : null;
    // Einzelgruppen (jede:r SuS eine eigene, damit nur eigene Einträge sichtbar sind) helfen beim Filtern nicht
    const groups = m ? usefulGroups(m.data).filter(g => m.data.groups[g]) : [];
    const tab = (k, l) => `<button data-lb="sub" data-k="${k}" class="${ui.sub === k ? 'active' : ''}">${l}</button>`;
    const lists = ui.sub !== 'setup', off = ignoresDays(ui);
    const opt = (v, l, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`;
    const head = `<div class="toolbar lg-noprint">
      ${books.length > 1 ? `<select data-lb="book" aria-label="Logbuch">${books.map((b, i) => `<option value="${i}" ${i === ui.cur ? 'selected' : ''}>${esc(b.label || b.title || 'Logbuch ' + b.cmid)}</option>`).join('')}</select>` : `<h2>${esc(book.label || book.title || 'Logbuch')}</h2>`}
      ${lists && m ? `<input id="lg-q" type="search" data-lb="q" value="${esc(ui.q)}" placeholder="Schüler:in suchen …" autocomplete="off" title="Eingabetaste öffnet den ersten Treffer">` : ''}
      ${lists && groups.length ? `<label>Gruppe <select data-lb="group"><option value="">alle SuS</option>${groups.map(g => `<option ${g === book.groupName ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></label>` : ''}
      ${lists && m && m.klass ? `<label>${esc(m.klass.label)} <select data-lb="klass"><option value="">alle</option>${m.klass.vals.map(v => `<option ${v === book.klass ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>` : ''}
      ${lists ? `<label ${off ? 'title="Bei „lange kein Eintrag“ zählen immer alle Einträge"' : ''}>Zeitraum <select data-lb="days" ${off ? 'disabled' : ''}>${[[0, 'alle Einträge'], [14, '2 Wochen'], [28, '4 Wochen'], [90, '3 Monate']].map(([d, l]) => opt(d, l, off ? 0 : ui.days)).join('')}</select></label>
      <label>Sortierung <select data-lb="sort">${opt('hints', 'Gesprächsanlass zuerst', ui.sort)}${opt('last', 'Lange kein Eintrag zuerst', ui.sort)}${opt('name', 'alphabetisch', ui.sort)}</select></label>` : ''}
      <button data-lb="reload" ${c && (c.state === 'load' || c.loading) ? 'disabled' : ''}>Neu laden</button>
      <a href="https://lernplattform.bycs.de/mod/data/view.php?id=${encodeURIComponent(book.cmid)}" target="_blank" rel="noopener">in Mebis öffnen</a></div>
      <div class="toolbar lg-noprint lg-subs">${tab('class', 'Überblick')}${tab('texts', 'Freitexte')}${tab('setup', '⚙ Einstellungen')}</div>`;
    if (c && c.data && lists) seen(book);
    if (ui.sub === 'setup') {
      if (m) setTimeout(drawPreview, 0);
      return head + manage(books) + (m ? setupView(m) + templateView(m) : `<div class="empty">${c && c.state === 'err' ? esc(c.msg) : 'Logbuch wird geladen …'}</div>`);
    }
    if (!c || (c.state === 'load' && !m)) return head + '<div class="empty">Logbuch wird geladen …</div>';
    if (c.state === 'err' && !m) return head + `<div class="empty"><p>${esc(c.msg)}</p></div>`;
    const load = c.loading ? `<p class="hint" id="lg-load">${esc(loadText(c))}</p>` : c.note ? `<p class="overdue">${esc(c.note)}</p>` : '';
    const warn = load + (c.state === 'err' ? `<p class="overdue">Neu laden fehlgeschlagen: ${esc(c.msg)}</p>` : '');
    const unsure = m.fields.some(f => f.unsure.length) && ui.sub === 'class' ? '<p class="hint">Einige Antworten konnten nicht sicher eingeordnet werden. <button class="link" data-lb="sub" data-k="setup">Jetzt prüfen</button></p>' : '';
    if (m.data.noNames) return head + '<div class="empty"><p>Die Listenansicht dieser Datenbank nutzt noch nicht die passende Vorlage. Sie wird gebraucht, damit Name und Antworten sicher zusammengehören.</p><p>Das ist einmal nötig und braucht Bearbeitungsrechte im Mebis-Kurs. Danach hier „Neu laden“ klicken.</p><button class="primary" data-lb="tpl">Anleitung und Vorlagen öffnen</button></div>';
    const sum = summarize(m, book);
    return head + warn + unsure + (ui.sub === 'texts' ? textView(m, sum, book) : ui.student ? studentView(m, sum, book) : classView(m, sum));
  }

  /* ---------- Kacheln in der Übersicht und Treffer in der Suche ---------- */
  const title = b => b.label || b.title || 'Logbuch';
  // „neu“ zählt seit dem letzten Öffnen des Logbuchs, nicht seit dem Laden für die Übersicht
  function seen(book) {
    const top = cache[book.cmid].data.entries.reduce((m, e) => Math.max(m, e.rid || 0), 0);
    if (top > (book.seenRid || 0)) { book.seenRid = top; store(); }
  }
  let running = false;
  async function loadAll(again) {
    if (running) return;
    running = true;
    try { for (const b of [...(S.logbooks || [])]) if (again || !cache[b.cmid]) await fetchBook(b); }
    finally { running = false; }
  }
  const onScreen = () => view.tab === 'log' || view.tab === 'search' || (view.tab === 'overview' && !view.course);
  function tiles() {
    const books = S.logbooks || [];
    if (books.some(b => !cache[b.cmid])) setTimeout(loadAll, 0);
    return books.map(b => {
      const c = cache[b.cmid], m = c && c.data && !c.data.noNames ? model(b) : null;
      const where = [b.groupName, m && m.klass && b.klass].filter(Boolean).map(esc).join(' · ');
      let body;
      if (m) {
        const sum = summarize(m, b, {}), fresh = sum.students.reduce((n, s) => n + s.fresh, 0);
        body = `<div class="sub">${where ? where + ' · ' : ''}${sum.students.length} SuS · ${sum.entries.length} Einträge · ${c.loading ? 'ältere werden geladen …' : 'Stand ' + esc(fmt(c.at))}</div>
          <div class="facts"><span><span class="pill ${sum.need ? 'open' : 'done'}">${sum.need}</span> SuS mit Gesprächsanlass</span>
          <span><span class="pill ${sum.quiet ? 'fail' : 'done'}">${sum.quiet}</span> SuS lange ohne Eintrag</span>
          ${fresh ? `<span><span class="pill new">+${fresh}</span> neu seit letztem Öffnen</span>` : ''}</div>${c.state === 'err' ? `<div class="sub">Neu laden fehlgeschlagen: ${esc(c.msg)}</div>` : ''}`;
      } else if (c && c.state === 'err') body = `<div style="margin-top:8px"><span class="pill err">${esc(c.msg)}</span></div>`;
      else if (c && c.data) body = '<div class="sub">Muss in Mebis noch eingerichtet werden. Zum Öffnen klicken.</div>';
      else body = '<div class="sub">wird geladen …</div>';
      return `<div class="card click" data-lb="open" data-cmid="${esc(b.cmid)}"><h2>${esc(title(b))}</h2>${body}</div>`;
    }).join('');
  }
  function search(toks) {
    const books = S.logbooks || [];
    if (books.some(b => !cache[b.cmid])) setTimeout(loadAll, 0);
    let count = 0;
    const html = books.map(b => {
      const c = cache[b.cmid], m = c && c.data && !c.data.noNames ? model(b) : null;
      if (!m) return c && c.state === 'err' ? `<p class="hint">${esc(title(b))}: ${esc(c.msg)}</p>` : c && c.data ? '' : `<p class="hint">${esc(title(b))} wird geladen …</p>`;
      const hits = summarize(m, { ...b, klass: '', groupName: '' }, { sort: 'name' }).students.filter(s => matches(s.name, toks));
      count += hits.length;
      return (hits.length ? `<div class="card s-card"><h2>${esc(title(b))}</h2>${hits.slice(0, 12).map(s => `<div class="lg-hit"><button class="link" data-lb="student" data-cmid="${esc(b.cmid)}" data-name="${esc(s.name)}">${esc(s.name)}</button>
        <span class="sub">${s.list.length} Einträge, zuletzt ${esc(day(s.last))}</span> <span class="lg-sig">${sigs(s, 3)}</span></div>`).join('')}${hits.length > 12 ? `<p class="hint">${hits.length - 12} weitere Treffer. Suche genauer eingeben.</p>` : ''}</div>` : '') +
        (c.loading ? `<p class="hint">${esc(title(b))}: ältere Einträge werden noch geladen …</p>` : '');
    }).join('');
    return { count, html };
  }

  const cmidOf = v => (/\/mod\/data\/[a-z]+\.php\?(?:.*&)?id=(\d+)/.exec(String(v)) || [])[1] || '';
  async function addBook(cmid, label) {
    ui.choice = null;
    let i = S.logbooks.findIndex(b => b.cmid === cmid);
    if (i < 0) { S.logbooks.push({ cmid, label: label || '', groupName: '' }); i = S.logbooks.length - 1; await store(); }
    ui.cur = i; ui.sub = 'class'; ui.student = null;
    view.tab = 'log'; view.course = null;
    redraw();
  }
  const addForm = () => `<div class="form lg-add"><label>Link zum Kurs oder zur Logbuch-Datenbank<input id="lg-url" placeholder="https://lernplattform.bycs.de/course/view.php?id=…"></label><label>Anzeigename<input id="lg-label" placeholder="optional, z. B. „LIFE 9a“"></label><button class="primary" data-lb="add">Hinzufügen</button></div>${ui.choice ? `<div class="lg-choice"><p>In diesem Kurs gibt es mehrere Datenbanken. Welche ist das Logbuch?</p>${ui.choice.list.map(b => `<button data-lb="take" data-cmid="${esc(b.cmid)}" data-label="${esc(ui.choice.label || b.name)}">${esc(b.name)}</button>`).join(' ')}</div>` : ''}`;
  const manage = books => `<div class="card section"><h2>Logbuch hinzufügen</h2>${addForm()}<div class="clist">${books.map((b, i) => `<div class="citem"><div class="grow"><strong>${esc(b.label || b.title || 'Logbuch')}</strong><div class="sub">ID ${esc(b.cmid)}${b.groupName ? ' · ' + esc(b.groupName) : ''}</div></div><button class="danger" data-lb="remove" data-i="${i}">entfernen</button></div>`).join('')}</div>
    <p class="hint">Logbuch-Einträge werden bei jedem Öffnen dieses Tools frisch aus Mebis geladen und nicht gespeichert. Gespeichert wird nur diese Liste mit den Feldeinstellungen.</p></div>`;

  // Zusammenführen: doppelte Einträge entfernen, gleiche Namen verschiedener Personen unterscheiden
  function tidy(data) {
    const seen = new Set();
    data.entries = data.entries.filter(e => { const k = e.rid || e; if (seen.has(k)) return false; seen.add(k); return true; });
    const by = {};
    data.entries.forEach(e => { e.raw = e.raw || e.name; const l = by[e.raw] = by[e.raw] || new Set(); l.add(+e.uid || 0); });
    data.entries.forEach(e => {
      if (by[e.raw].size < 2) { e.name = e.raw; return; }
      const k = [...by[e.raw]].sort((a, b) => a - b).indexOf(+e.uid || 0);
      e.name = e.raw + (k ? ` (${k + 1})` : '');
    });
    delete data.cacheGroups;
  }

  async function ask(msg) {
    try { return (await browser.runtime.sendMessage(msg)) || { error: 'Keine Antwort der Erweiterung.' }; }
    catch (e) { return { error: String(e && e.message || e) }; }
  }

  async function fetchBook(book) {
    const cmid = String(book.cmid), old = cache[cmid];
    if (old && (old.state === 'load' || old.loading)) return;
    cache[cmid] = { ...(old || {}), state: 'load' };
    const r = await ask({ type: 'mf-logbook', cmid });
    if (r.error) {
      cache[cmid] = { ...(old || {}), state: 'err', msg: r.error };
      if (onScreen()) redraw();
      return;
    }
    if (!r.noNames) tidy(r);
    const c = cache[cmid] = { state: 'ok', data: r, at: Date.now(), loading: !!r.more };
    const b = S.logbooks.find(x => x.cmid === cmid);
    if (b) {
      if (!old) b.prevRid = b.seenRid || 0;      // beim ersten Laden in diesem Tab: „neu“ seit dem letzten Besuch
      b.title = r.title; delete b.seen; delete b.prevSeen;
      await store();
    }
    if (onScreen()) redraw();
    // ältere Einträge seitenweise nachladen
    let more = r.more;
    for (let page = 1; more && page < 60 && cache[cmid] === c; page++) {
      const n = await ask({ type: 'mf-logpage', cmid, page });
      if (n.error) { c.note = `Ältere Einträge konnten nicht vollständig geladen werden: ${n.error}`; break; }
      const before = r.entries.length;
      r.entries.push(...n.entries); Object.assign(r.dates, n.dates); tidy(r);
      more = n.more && r.entries.length > before;
      progress(cmid);
    }
    if (cache[cmid] !== c || !c.loading) return;
    if (!c.note) {
      const { total } = await ask({ type: 'mf-logcount', cmid });
      if (total > r.entries.length) c.note = `${total - r.entries.length} von ${total} Einträgen konnten nicht geladen werden.`;
    }
    c.loading = false;
    if (onScreen()) redraw();
  }
  // Während des Nachladens nur die Statuszeile ändern, damit die Seite nicht springt
  function progress(cmid) {
    const el = document.querySelector('#lg-load'), book = S.logbooks[ui.cur];
    if (el && book && book.cmid === cmid) el.textContent = loadText(cache[cmid]);
  }
  const loadText = c => `Ältere Einträge werden geladen … bisher ${c.data.entries.length}. Die Auswertung aktualisiert sich danach von selbst.`;
  const store = () => save({ logbooks: S.logbooks });
  const redraw = () => window.dispatchEvent(new Event('mf-redraw'));

  document.addEventListener('click', async e => {
    const el = e.target.closest('[data-lb]');
    if (!el || el.matches('select, input') || el.disabled) return;
    const a = el.dataset.lb, book = S.logbooks[ui.cur];
    if ((a === 'student' && el.dataset.cmid) || a === 'open') {   // aus Suche oder Übersicht
      const i = S.logbooks.findIndex(b => b.cmid === el.dataset.cmid);
      if (i < 0) return;
      Object.assign(ui, { cur: i, sub: 'class', student: el.dataset.name || null, q: '', only: '', days: 0 });
      view.tab = 'log'; view.course = null; view.q = ''; $('#search').value = '';
      redraw(); window.scrollTo(0, 0);
    }
    else if (a === 'student') { ui.student = el.dataset.name; ui.sub = 'class'; redraw(); window.scrollTo(0, 0); }
    else if (a === 'only') { ui.only = ui.only === el.dataset.k ? '' : el.dataset.k; redraw(); }
    else if (a === 'all') { ui.only = ''; ui.q = ''; redraw(); }
    else if (a === 'new') { view.tab = 'log'; view.course = null; ui.sub = 'setup'; ui.student = null; redraw(); }
    else if (a === 'tpl') { ui.sub = 'setup'; ui.open.tpl = true; redraw(); const d = $('#lg-adv'); if (d) d.scrollIntoView(); }
    else if (a === 'back') { ui.student = null; redraw(); }
    else if (a === 'sub') { ui.sub = el.dataset.k; ui.student = null; redraw(); }
    else if (a === 'reload') { fetchBook(book); redraw(); }
    else if (a === 'print') window.print();
    else if (a === 'reset') { book.roles = {}; book.scores = {}; book.labels = {}; await store(); redraw(); }
    else if (a === 'copy') {
      const ta = el.closest('.lg-tpl').querySelector('textarea');
      try { await navigator.clipboard.writeText(ta.value); } catch (x) { ta.select(); document.execCommand('copy'); }
      el.textContent = 'Kopiert ✓'; setTimeout(() => { el.textContent = 'Kopieren'; }, 1500);
    }
    else if (a === 'add') {
      const v = document.querySelector('#lg-url').value.trim(), label = document.querySelector('#lg-label').value.trim(), cmid = cmidOf(v);
      if (cmid) { await addBook(cmid, label); return; }
      // Kurs-Link oder Nummer: Logbücher im Kurs suchen
      const m = /\/course\/(?:view|overview)\.php\?(?:.*&)?id=(\d+)/.exec(v) || /^(\d+)$/.exec(v);
      if (!m) { alert('Bitte den Link zum Kurs oder zur Logbuch-Datenbank eintragen.'); return; }
      el.disabled = true; el.textContent = 'Suche …';
      let r;
      try { r = await browser.runtime.sendMessage({ type: 'mf-databases', course: m[1] }); } catch (x) { r = { error: String(x && x.message || x) }; }
      const list = (r && r.list) || [];
      if (list.length === 1) { await addBook(list[0].cmid, label || list[0].name); return; }
      if (!list.length && /^\d+$/.test(v)) { await addBook(v, label); return; }
      ui.choice = list.length ? { list, label } : null;
      redraw();
      if (!list.length) alert(r && r.error ? r.error : 'In diesem Kurs wurde keine Datenbank gefunden.');
    }
    else if (a === 'take') {
      const { cmid, course, label } = el.dataset;
      if (course) {                    // leere Kurs-Kachel wird durch das Logbuch ersetzt
        S.courses = S.courses.filter(c => ckey(c) !== course);
        await save({ courses: S.courses });
      }
      await addBook(cmid, label);
    }
    else if (a === 'remove') {
      const b = S.logbooks[+el.dataset.i];
      if (!confirm(`„${b.label || b.title || 'Logbuch'}“ aus der Liste entfernen? In Mebis bleibt alles erhalten.`)) return;
      delete cache[b.cmid]; S.logbooks.splice(+el.dataset.i, 1); ui.cur = 0; await store(); redraw();
    }
  });
  document.addEventListener('change', async e => {
    const el = e.target.closest('[data-lb]');
    if (!el) return;
    const a = el.dataset.lb, book = S.logbooks[ui.cur];
    if (a === 'book') { ui.cur = +el.value; ui.student = null; ui.q = ''; ui.only = ''; }
    else if (a === 'group') { book.groupName = el.value; await store(); }
    else if (a === 'klass') { book.klass = el.value; ui.student = null; await store(); }
    else if (a === 'label') { book.labels = { ...(book.labels || {}), [el.dataset.f]: el.value.trim() }; await store(); }
    else if (a === 'days') ui.days = +el.value;
    else if (a === 'sort') ui.sort = el.value;
    else if (a === 'hints') ui.onlyHints = el.checked;
    else if (a === 'role') { book.roles = { ...(book.roles || {}), [el.dataset.f]: el.value }; await store(); }
    else if (a === 'score') { const s = book.scores = { ...(book.scores || {}) }; s[el.dataset.f] = { ...(s[el.dataset.f] || {}), [el.dataset.v]: +el.value }; await store(); }
    else return;
    redraw();
  });
  let typing = null;
  document.addEventListener('input', e => {
    if (e.target.id !== 'lg-q') return;
    clearTimeout(typing);
    ui.q = e.target.value;
    typing = setTimeout(() => { ui.student = null; redraw(); }, 120);
  });
  document.addEventListener('keydown', e => {
    if (e.target.id !== 'lg-q') return;
    if (e.key === 'Escape') { clearTimeout(typing); ui.q = ''; ui.student = null; redraw(); }
    if (e.key !== 'Enter' || ui.sub !== 'class') return;
    clearTimeout(typing);
    const book = S.logbooks[ui.cur], m = model(book), first = m && tokens(ui.q).length && summarize(m, book).shown[0];
    if (first) { ui.student = first.name; redraw(); }
  });
  // Auf- und zugeklappte Bereiche beim Neuzeichnen behalten
  document.addEventListener('toggle', e => { const k = e.target.dataset && e.target.dataset.open; if (k && e.target.isConnected) ui.open[k] = e.target.open; }, true);
  return { render, addBook, cmidOf, tiles, search, reload: () => loadAll(true), _test: { autoScore, findHints, templates, model, cache } };
})();
