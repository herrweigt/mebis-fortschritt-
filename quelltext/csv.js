/* Parser für den Moodle-Aktivitätsabschlussbericht (CSV-Export).
   Erkennt Spalten anhand ihres Inhalts, damit kleine Formatunterschiede
   zwischen Moodle-Versionen nichts kaputt machen. */
const MebisCSV = (() => {
  function parseCSV(text, forced) {
    text = String(text || '').replace(/^﻿/, '');
    const firstLine = text.split(/\r?\n/)[0] || '';
    const count = ch => firstLine.split(ch).length - 1;
    const cands = [[',', count(',')], [';', count(';')], ['\t', count('\t')]];
    cands.sort((a, b) => b[1] - a[1]);
    const sep = forced ? forced : cands[0][1] > 0 ? cands[0][0] : ',';

    const rows = [];
    let row = [], field = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQ = false;
        } else field += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === sep) { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(c => String(c).trim() !== ''));
  }

  // 'done' | 'open' | 'fail' | null (kein Status)
  function classify(v) {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return null;
    if (/nicht\s+abgeschlossen|not\s+completed|incomplete|unvollständig/.test(s)) return 'open';
    if (/nicht\s+bestanden|did\s+not\s+achieve|\bfail/.test(s)) return 'fail';
    if (/abgeschlossen|completed|bestanden|passed|erledigt/.test(s)) return 'done';
    return null;
  }

  function interpret(rows) {
    if (!rows.length) return { activities: [], students: {} };
    const header = rows[0].map(h => String(h).trim());
    const body = rows.slice(1);
    const ncol = Math.max(header.length, ...body.map(r => r.length));

    // Statusspalten: überwiegend Werte wie "Abgeschlossen"/"Nicht abgeschlossen"
    const statusCols = [];
    for (let c = 0; c < ncol; c++) {
      const vals = body.map(r => String(r[c] ?? '').trim()).filter(Boolean);
      if (!vals.length) continue;
      const hits = vals.filter(v => classify(v) !== null).length;
      if (hits / vals.length >= 0.6) statusCols.push(c);
    }

    // Namensspalte(n)
    const find = re => header.findIndex(h => re.test(h));
    const vorname = find(/^vorname$|^first\s*name$/i);
    const nachname = find(/^nachname$|^(last|sur)\s*name$/i);
    let nameCol = find(/^(vollständiger\s+)?name$|^full\s*name$|^teilnehmer/i);
    if (nameCol < 0 && !(vorname >= 0 && nachname >= 0)) {
      for (let c = 0; c < ncol; c++) {
        if (statusCols.includes(c)) continue;
        const vals = body.map(r => String(r[c] ?? '').trim()).filter(Boolean);
        if (vals.length && vals.every(v => !/^\d+$/.test(v) && !/@/.test(v))) { nameCol = c; break; }
      }
    }
    const nameOf = r => {
      if (vorname >= 0 && nachname >= 0 && nameCol < 0) {
        return `${String(r[nachname] ?? '').trim()}, ${String(r[vorname] ?? '').trim()}`;
      }
      return String(r[nameCol] ?? '').trim();
    };

    // Aktivitätsnamen aus der Kopfzeile
    const activities = [];
    const actCols = [];
    statusCols.forEach((c, i) => {
      let name = header[c] || '';
      if (!name && c > 0 && !statusCols.includes(c - 1)) name = header[c - 1] || '';
      if (!name) name = `Aktivität ${i + 1}`;
      let unique = name, k = 2;
      while (activities.includes(unique)) unique = `${name} (${k++})`;
      activities.push(unique);
      actCols.push(c);
    });

    const students = {};
    body.forEach(r => {
      let name = nameOf(r);
      if (!name || name === ',') return;
      let unique = name, k = 2;
      while (students[unique]) unique = `${name} (${k++})`;
      const st = {};
      actCols.forEach((c, i) => { st[activities[i]] = classify(r[c]) || 'open'; });
      students[unique] = st;
    });
    return { activities, students };
  }

  function parse(text) { return interpret(parseCSV(text)); }

  /* ---------- Testbericht (mod/quiz/report.php, CSV) ----------
     Eine Zeile pro Versuch; SuS ohne Versuch haben "-" in Status/Bewertung.
     Ergebnis pro Schüler: s = 'done' | 'progress' | 'open', g = beste Punktzahl. */
  function num(v) {
    const s = String(v || '').trim().replace(/\s/g, '');
    if (!/^-?\d+([.,]\d+)?$/.test(s)) return null;
    return parseFloat(s.replace(',', '.'));
  }
  function quizStatus(v) {
    const s = String(v || '').trim().toLowerCase();
    if (/beendet|finished|abgeschlossen/.test(s)) return 'finished';
    if (/bearbeitung|progress|überfällig|overdue/.test(s)) return 'progress';
    if (/nie\s+abgegeben|abandoned|never/.test(s)) return 'abandoned';
    return 'none';
  }
  function looksLikeQuizCSV(text) {
    const first = String(text || '').replace(/^﻿/, '').split(/\r?\n/)[0] || '';
    return /nachname|last\s*name|surname/i.test(first) && /status|zustand|state/i.test(first);
  }
  function parseQuiz(text) {
    const rows = parseCSV(text);
    if (!rows.length) return { max: null, students: {} };
    const h = rows[0].map(x => String(x).trim());
    const idx = re => h.findIndex(x => re.test(x));
    const cNach = idx(/^nachname$|^(last|sur)\s*name$/i);
    const cVor = idx(/^vorname$|^first\s*name$/i);
    const cStat = idx(/^status$|^zustand$|^state$/i);
    const cBeg = idx(/^begonnen|^started/i);
    const cEnd = idx(/^beendet|^completed|^abgeschlossen/i);
    const cGrade = idx(/^bewertung|^grade/i);
    let max = null;
    if (cGrade >= 0) { const m = /\/\s*([\d.,]+)/.exec(h[cGrade]); if (m) max = num(m[1]); }

    const students = {};
    rows.slice(1).forEach(r => {
      const nach = String(r[cNach] ?? '').trim();
      const vor = cVor >= 0 ? String(r[cVor] ?? '').trim() : '';
      if (!nach || /durchschnitt|average/i.test(nach + ' ' + vor)) return;
      const name = vor ? `${nach}, ${vor}` : nach;
      const st = quizStatus(cStat >= 0 ? r[cStat] : '');
      const g = cGrade >= 0 ? num(r[cGrade]) : null;
      const rawGrade = cGrade >= 0 ? String(r[cGrade] ?? '').trim() : '';
      const cur = students[name] || { s: 'open', g: null, n: 0, abandoned: false, pending: false, fin: '', beg: '' };
      if (st !== 'none') cur.n++;
      if (st === 'finished') {
        if (cur.s !== 'done' || (g !== null && (cur.g === null || g > cur.g))) {
          cur.fin = cEnd >= 0 ? String(r[cEnd] ?? '').trim() : '';
        }
        cur.s = 'done';
        if (g !== null && (cur.g === null || g > cur.g)) cur.g = g;
        if (g === null && rawGrade && rawGrade !== '-') cur.pending = true;
      } else if (st === 'progress' && cur.s !== 'done') {
        cur.s = 'progress';
        cur.beg = cBeg >= 0 ? String(r[cBeg] ?? '').trim() : '';
      } else if (st === 'abandoned') cur.abandoned = true;
      students[name] = cur;
    });
    Object.values(students).forEach(c => { if (c.s === 'done' && c.g !== null) c.pending = false; });
    return { max, students };
  }

  return { parseCSV, classify, interpret, parse, parseQuiz, looksLikeQuizCSV, num };
})();

if (typeof module !== 'undefined') module.exports = MebisCSV;
