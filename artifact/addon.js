'use strict';
// feder als Claude-Artifact. Läuft nach app.js und ergänzt: Speicherung in Claude (db),
// Downloads, Mathe in Handschrift, Blatt ausfüllen mit Claude und Chat.
{
const uses = new Map();
const use = (name) => { if (!uses.has(name)) uses.set(name, window.claude?.use ? window.claude.use(name).catch(() => null) : Promise.resolve(null)); return uses.get(name); };
const ls = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

/* ---------- Was im Artifact gesperrt ist ---------- */
// confirm() ist gesperrt: zweimal tippen bestätigt.
let pending = null;
window.confirm = (msg) => {
  if (/^Diese Sicherung ersetzt/.test(msg)) return true; // Datei wurde bewusst gewählt
  if (pending && pending.msg === msg && Date.now() - pending.t < 6000) { pending = null; return true; }
  pending = { msg, t: Date.now() }; toast(msg + ' Zum Bestätigen nochmal tippen.'); return false;
};
const DL_ERR = { rejected_extension: 'Dieses Dateiformat kann hier nicht gespeichert werden.', too_large: 'Die Datei ist zu groß.', rate_limited: 'Es ist schon ein Speichern-Dialog offen. Bitte kurz warten.', host_unavailable: 'Diese App kann keine Dateien speichern. Bitte im Browser öffnen.' };
const plainDownload = download;
download = async (blob, name) => {
  const dl = await use('downloads');
  if (!dl) { if (!window.claude) return plainDownload(blob, name); toast('Dateien speichern geht hier nicht.'); return; }
  const gn = /\.goodnotes$/.test(name); if (gn) name += '.zip';
  try { await dl.save({ filename: name, data: blob }); if (gn) toast('Gespeichert als .zip: In der Dateien-App „.zip“ aus dem Namen löschen, dann mit GoodNotes öffnen.'); }
  catch (e) { if (e?.code !== 'declined') toast(DL_ERR[e?.code] || 'Speichern fehlgeschlagen.'); }
};

/* ---------- Eingebettete Handschrift ---------- */
const EMB = window.FEDER_EMBEDDED;
const embedded = () => { try { return EMB?.glyphs ? normalizedState({ version: 1, text: '', glyphs: EMB.glyphs, settings: EMB.settings || {} }) : null; } catch { return null; } };
let embDone = false;
const baseSync = syncControls;
syncControls = function () {
  if (!embDone) { embDone = true; const e = embedded(); if (e && !Object.keys(state.glyphs).length) { state.glyphs = e.glyphs; if (EMB.settings) state.settings = e.settings; } }
  return baseSync();
};

/* ---------- PDFs ohne komprimierte Objekt-Streams ----------
   GoodNotes liest die Seitengröße (MediaBox) aus dem Hintergrund-PDF. In komprimierten Objekt-Streams
   fand es sie offenbar nicht und zeigte nur ein winziges weißes Papier. */
{ const save = PDFLib.PDFDocument.prototype.save; PDFLib.PDFDocument.prototype.save = function (o) { return save.call(this, { useObjectStreams: false, ...o }); }; }

/* ---------- Speichern in Claude (db), in gepackten Teilen ---------- */
const cloud = { db: null, uid: null, ready: false, timer: 0, saving: false, again: false, chunks: [] };
const base = () => `data/users/${cloud.uid}/feder`;
const setDirty = (on) => ls.set('feder-dirty', on ? '1' : '0');
async function gz(str) {
  const buf = new Uint8Array(await new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768)); return btoa(s);
}
const ungz = (b) => new Response(new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
async function applyWorkspace(data) {
  const incoming = normalizedState(data.current), arc = data.archive ? normalizedArchive(data.archive) : archive;
  if (!Object.keys(incoming.glyphs).length) incoming.glyphs = embedded()?.glyphs || {};
  const image = incoming.template ? await loadImage(incoming.template) : null;
  state = incoming; archive = arc; archiveAvailable = true; deletedDocument = null; templateImage = image; strokes = [];
  selectedBoxId = MAIN_BOX; selectedBoxPage = null; deletedBoxes = null; currentPage = 0;
  syncControls(); renderLetters(); renderVariants(); renderDrawing(); renderArchive(); requestRender();
  try { await localWrite({ current: state, archive }); } catch {}
}
async function cloudLoad() {
  const snap = await cloud.db.doc(base()).get();
  if (!snap.exists) { if (!snap.metadata.fromCache) { cloud.ready = true; if (Object.keys(state.glyphs).length || allText().trim() || archive.documents.length) cloudSave(); } return; }
  const meta = snap.data(), parts = [];
  for (let i = 0; i < meta.n; i++) { const c = await cloud.db.doc(`${base()}/ws/${i}`).get(); if (!c.exists) throw new Error('Teil fehlt'); parts.push(c.data().d); }
  cloud.chunks = parts; cloud.ready = true;
  if (ls.get('feder-dirty') === '1') { cloudSave(); return; } // Änderungen von hier, bevor Claude erreichbar war
  await applyWorkspace(JSON.parse(await ungz(parts.join(''))));
  $('#save-status').textContent = '✓ Aus Claude geladen';
}
function scheduleCloud() { clearTimeout(cloud.timer); cloud.timer = setTimeout(cloudSave, 1500); }
async function cloudSave() {
  if (!cloud.ready) return; if (cloud.saving) { cloud.again = true; return; }
  cloud.saving = true;
  try {
    const b = await gz(JSON.stringify({ current: state, archive })), parts = [];
    for (let i = 0; i < b.length; i += 200000) parts.push(b.slice(i, i + 200000));
    for (let i = 0; i < parts.length; i++) if (parts[i] !== cloud.chunks[i]) await cloud.db.doc(`${base()}/ws/${i}`).set({ d: parts[i] });
    for (let i = parts.length; i < cloud.chunks.length; i++) await cloud.db.doc(`${base()}/ws/${i}`).delete();
    await cloud.db.doc(base()).set({ n: parts.length, at: Date.now() });
    cloud.chunks = parts; setDirty(false); $('#save-status').textContent = '✓ In Claude gespeichert';
  } catch (e) {
    $('#save-status').textContent = 'In Claude speichern fehlgeschlagen — bitte sichern';
    if (e?.code === 'quota_exceeded') toast('Der Speicher ist voll. Bitte alte Dokumente im Archiv entfernen.');
  } finally { cloud.saving = false; if (cloud.again) { cloud.again = false; scheduleCloud(); } }
}
const localWrite = writeWorkspace;
writeWorkspace = async (entries) => {
  let error = null; try { await localWrite(entries); } catch (e) { error = e; }
  if (cloud.db) { if (!cloud.ready) setDirty(true); else scheduleCloud(); return; }
  if (!window.claude) { if (error) throw error; return; }
  setDirty(true); if (error) throw error;
};
(async () => {
  const [d, u] = await Promise.all([use('db'), use('user')]);
  const uid = await u?.id?.().catch(() => null);
  if (!d || !uid) return;
  cloud.db = d; cloud.uid = uid;
  try { await cloudLoad(); } catch { $('#save-status').textContent = 'Claude-Speicher nicht erreichbar — lokal gespeichert'; }
  loadPrefs(); loadChats();
})();

/* ---------- Mathe ---------- */
GROUPS.math = [...'−·<>π√×÷≈≠≤≥[]|'];
const ALT = { '−': ['-', 0], '·': ['.', 45], '×': ['x', 0] }; // Ersatz aus eigenen Zeichen
const CMD = { pi: 'π', cdot: '·', times: '×', div: ':', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', pm: '±', infty: '∞', degree: '°', circ: '°', alpha: 'α', beta: 'β', Delta: 'Δ', lt: '<', gt: '>', '%': '%', '{': '(', '}': ')' };
function parseTex(s) {
  let i = 0;
  const arg = () => { while (s[i] === ' ') i++; if (s[i] === '{') { i++; const g = seq(); i++; return g; } const a = atom(); return a ? [a] : []; };
  function atom() {
    const c = s[i];
    if (c === '\\') {
      const name = /^\\([a-zA-Z]+|.)/.exec(s.slice(i))?.[1] ?? ''; i += name.length + 1;
      if (/^[dt]?frac$/.test(name)) return { t: 'frac', a: arg(), b: arg() };
      if (name === 'sqrt') { if (s[i] === '[') i = s.indexOf(']', i) + 1 || s.length; return { t: 'sqrt', a: arg() }; }
      if (['left', 'right', '!', ';'].includes(name)) return null;
      if ([',', ' ', 'quad'].includes(name)) return { t: 'sp' };
      if (['text', 'mathrm', 'mathbf'].includes(name)) return { t: 'grp', a: arg() };
      return { t: 'c', c: CMD[name] ?? (name.length === 1 ? name : '') };
    }
    i++;
    if (c === '{') { const g = seq(); i++; return { t: 'grp', a: g }; }
    if (c === '^' || c === '_') return { t: c === '^' ? 'sup' : 'sub', a: arg() };
    if (c === ' ') return null;
    return { t: 'c', c: c === '*' ? '·' : c === '-' ? '−' : c };
  }
  function seq() { const out = []; while (i < s.length && s[i] !== '}') { const a = atom(); if (a) out.push(a); } return out; }
  return seq();
}
const texChars = (e) => e.replace(/\\([a-zA-Z]+)/g, (_, n) => CMD[n] || '').replace(/[{}^_\\\s]/g, '').replace(/-/g, '−').replace(/\*/g, '·');
function withSize(size, fn) { const s = state.settings, old = s.size; s.size = size; try { return fn(); } finally { s.size = old; } }
const glyphAt = (c, size, rng) => withSize(size, () => glyphFor(c, rng));
function hand(points, rng, size) { // Linie mit leichter Handunruhe
  const out = [];
  for (let j = 0; j < points.length - 1; j++) {
    const [ax, ay] = points[j], [bx, by] = points[j + 1], n = Math.max(2, Math.ceil(Math.hypot(bx - ax, by - ay) / (size * .35)));
    for (let k = 0; k < n; k++) { const t = k / n; out.push([ax + (bx - ax) * t + (rng() - .5) * size * .04, ay + (by - ay) * t + (rng() - .5) * size * .05]); }
  }
  out.push(points[points.length - 1]); return out;
}
function mathLayout(nodes, size, rng) {
  let x = 0, asc = size * 1.7, desc = size * .5; const items = [];
  const put = (b, dx, dy) => { for (const it of b.items) items.push(it.t === 'g' ? { ...it, x: it.x + dx, y: it.y + dy } : { t: 'l', pts: it.pts.map(([px, py]) => [px + dx, py + dy]) }); };
  for (const n of nodes) {
    if (n.t === 'c') { if (!n.c) continue; const g = glyphAt(n.c, size, rng); items.push({ t: 'g', g, size, x, y: 0 }); x += g.width + g.gap; }
    else if (n.t === 'sp') x += size * .5;
    else if (n.t === 'grp') { const b = mathLayout(n.a, size, rng); put(b, x, 0); x += b.w; asc = Math.max(asc, b.asc); desc = Math.max(desc, b.desc); }
    else if (n.t === 'sup' || n.t === 'sub') { const b = mathLayout(n.a, size * .62, rng), dy = n.t === 'sup' ? -size * 1.05 : size * .45; put(b, x, dy); x += b.w + size * .1; asc = Math.max(asc, b.asc - dy); desc = Math.max(desc, b.desc + dy); }
    else if (n.t === 'frac') {
      const a = mathLayout(n.a, size * .85, rng), b = mathLayout(n.b, size * .85, rng), w = Math.max(a.w, b.w) + size * .5, axis = -size * .55;
      const ya = axis - size * .3 - a.desc, yb = axis + size * .3 + b.asc;
      put(a, x + (w - a.w) / 2, ya); put(b, x + (w - b.w) / 2, yb);
      items.push({ t: 'l', pts: hand([[x + size * .1, axis], [x + w - size * .1, axis]], rng, size) });
      asc = Math.max(asc, a.asc - ya); desc = Math.max(desc, yb + b.desc); x += w + size * .2;
    } else if (n.t === 'sqrt') {
      const b = mathLayout(n.a, size, rng), top = -(b.asc + size * .25);
      items.push({ t: 'l', pts: hand([[x, -size * .45], [x + size * .25, -size * .6], [x + size * .55, size * .15], [x + size * .95, top], [x + size * 1.25 + b.w + size * .15, top]], rng, size) });
      put(b, x + size * 1.15, 0); x += size * 1.25 + b.w + size * .35; asc = Math.max(asc, -top + size * .2);
    }
  }
  return { w: x, asc, desc, items };
}
const mathBox = (tex, size, rng) => mathLayout(parseTex(tex), size, rng);
function drawGlyphAt(ctx, g, x, y, size, k) {
  const s = state.settings, unit = size / REF_XHEIGHT;
  ctx.save(); ctx.translate(x, y); ctx.transform(1, 0, g.slant, 1, 0, 0);
  if (g.v) { ctx.scale(unit * s.width / 100 * g.stretch, unit * g.stretch); ctx.translate(-g.b.minX, -g.baseline); trace(ctx, g.v.strokes, g.v.pen / 2.5 * s.strokeWidth * k / (unit * g.stretch), s.ink); }
  else if (s.fallback) { ctx.scale(s.width / 100 * g.stretch, g.stretch); ctx.font = `${size * 1.42}px 'Segoe Print','Bradley Hand','Comic Sans MS',cursive`; ctx.fillStyle = s.ink; ctx.fillText(g.char, 0, -g.baseline); }
  ctx.restore();
}
function drawMath(ctx, m, x, y, k) {
  for (const it of m.items) {
    if (it.t === 'g') drawGlyphAt(ctx, it.g, x + it.x, y + it.y, it.size, k);
    else trace(ctx, [it.pts.map(([px, py]) => [x + px, y + py])], state.settings.strokeWidth * k, state.settings.ink);
  }
}
// Mathe im Studio: $…$ wird beim Setzen zu einem Platzhalterzeichen.
const mathOf = new Map(), mathKey = new Map();
const encodeMath = (t) => t.replace(/\$([^$\n]+)\$/g, (_, e) => { let c = mathKey.get(e); if (!c) { c = String.fromCharCode(0xE000 + mathKey.size % 6000); mathKey.set(e, c); mathOf.set(c, e); } return c; });
const baseGlyphFor = glyphFor;
glyphFor = function (char, rng) {
  const tex = mathOf.get(char);
  if (tex) { const s = state.settings, m = mathBox(tex, s.size, rng); return { char, math: m, v: null, b: null, baseline: 0, width: m.w, slant: 0, stretch: 1, gap: s.size * .12 }; }
  const alt = ALT[char];
  if (alt && !state.glyphs[char]?.length && state.glyphs[alt[0]]?.length) { const g = baseGlyphFor(alt[0], rng); return { ...g, char, baseline: g.baseline + alt[1] }; }
  return baseGlyphFor(char, rng);
};
const baseLayout = layoutTextBoxes;
layoutTextBoxes = function () { const bt = boxText; boxText = (b) => encodeMath(bt(b)); try { return baseLayout(); } finally { boxText = bt; } };
neededChars = () => [...new Set([...allText().replace(/\$([^$\n]+)\$/g, (_, e) => texChars(e))].filter((c) => !/^\s$/u.test(c) && !(ALT[c] && !state.glyphs[c]?.length && state.glyphs[ALT[c][0]]?.length)))];
const baseInk = drawPageInk;
drawPageInk = function (ctx, index) {
  const all = pages[index] || [], math = all.filter((g) => g.math);
  if (!math.length) return baseInk(ctx, index);
  pages[index] = all.filter((g) => !g.math); try { baseInk(ctx, index); } finally { pages[index] = all; }
  for (const g of math) drawMath(ctx, g.math, g.x, g.y, 1);
};

/* ---------- Claude ---------- */
let sample = null;
document.body.classList.add('no-ai');
use('sample').then((s) => { sample = s; document.body.classList.toggle('no-ai', !s); });
const AI_ERR = {
  rate_limited: 'Gerade zu viele Anfragen oder dein Claude-Limit ist erreicht. Bitte etwas warten und dann nochmal tippen.',
  session_expired: 'Bitte melde dich neu bei Claude an.', image_rejected: 'Ein Bild wurde abgelehnt (Format oder Größe). Bitte ein anderes wählen.',
  refused: 'Claude hat diese Anfrage abgelehnt.', empty_completion: 'Claude hat nichts geantwortet. Bitte anders fragen.',
  prompt_too_large: 'Zu viel auf einmal. Bitte einen neuen Chat beginnen oder weniger Seiten senden.',
  images_unavailable: 'Bilder können hier nicht an Claude gesendet werden.', invalid_json: 'Die Antwort war nicht lesbar. Bitte nochmal tippen.',
  not_granted: 'Claude wurde für diese Seite nicht erlaubt.', sampling_disabled: 'Claude ist für dieses Konto nicht verfügbar.',
};
const aiError = (e) => { if (['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed'].includes(e?.code)) { sample = null; document.body.classList.add('no-ai'); } return AI_ERR[e?.code] || 'Verbindung unterbrochen. Bitte nochmal tippen.'; };
const TIER = { 'claude-haiku-5-5': 'quick', 'claude-sonnet-5-5': 'default', 'claude-opus-5-5': 'complex', 'claude-fable-5-2': 'complex' };
const modelOpts = () => { const model = $('#opt-model').value; return { model, modelTier: TIER[model], effort: $('#opt-effort').value }; };
const modelNote = (res) => { const want = $('#opt-model').value; return res.modelApplied === want ? '' : `Geantwortet hat ${res.modelApplied || 'Modellstufe „' + res.modelTierApplied + '“'} statt ${$('#opt-model').selectedOptions[0].textContent}.`; };
const PREFS = ['opt-model', 'opt-effort', 'opt-length', 'opt-level', 'opt-paper'];
function loadPrefs() {
  const apply = (p) => { for (const id of PREFS) if (p?.[id] && [...$('#' + id).options].some((o) => o.value === p[id])) $('#' + id).value = p[id]; };
  try { apply(JSON.parse(ls.get('feder-ai') || 'null')); } catch {}
  if (cloud.db) cloud.db.doc(`data/users/${cloud.uid}/prefs`).get().then((s) => s.exists && apply(s.data())).catch(() => {});
}
for (const id of PREFS) $('#' + id).addEventListener('change', () => {
  const p = Object.fromEntries(PREFS.map((i) => [i, $('#' + i).value])); ls.set('feder-ai', JSON.stringify(p));
  cloud.db?.doc(`data/users/${cloud.uid}/prefs`).set(p).catch(() => {});
});
loadPrefs();
function parseJSON(text) {
  for (const t of [text, /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) { try { if (t) return JSON.parse(t); } catch {} }
  throw { code: 'invalid_json' };
}

/* ---------- Blatt ---------- */
const sheet = [], fields = []; let selId = null, adding = false, drag = null, sheetPage = 0, zoom = 1, fieldSeq = 0, fillCtl = null;
const status = (msg, err = false) => { $('#fill-status').textContent = msg; $('#fill-status').classList.toggle('error', err); };
// Weiße Box unten: wird ins Bild eingebrannt, damit Claude Hinweise am Blattrand nie sieht.
async function bake(P) {
  const c = pageCanvas(P.w, P.h), x = c.getContext('2d'), bmp = await createImageBitmap(P.origBlob);
  x.drawImage(bmp, 0, 0, P.w, P.h); bmp.close?.();
  if (P.cover && $('#cover-on').checked) { x.fillStyle = '#fff'; x.fillRect(P.cover.x * P.w, P.cover.y * P.h, P.cover.w * P.w, P.cover.h * P.h); }
  const data = x.getImageData(0, 0, P.w, P.h).data, lum = new Uint8Array(P.w * P.h);
  for (let i = 0; i < lum.length; i++) lum[i] = data[i * 4] * .3 + data[i * 4 + 1] * .59 + data[i * 4 + 2] * .11;
  P.lum = lum; P.url = c.toDataURL('image/jpeg', .9); P.blob = await canvasBlob(c, 'image/jpeg', .85);
  const img = P.el?.querySelector('img'); if (img) img.src = P.url;
}
async function addCanvasPage(canvas, cover = true) {
  const P = { w: canvas.width, h: canvas.height, origBlob: await canvasBlob(canvas, 'image/jpeg', .95), cover: cover ? { x: 0, y: .92, w: 1, h: .08 } : null };
  await bake(P); sheet.push(P);
}
function pageCanvas(w, h) { const c = document.createElement('canvas'); c.width = Math.round(w); c.height = Math.round(h); const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); return c; }
async function loadSheet(files) {
  if (!files.length) return;
  if (sheet.length && !confirm('Das aktuelle Blatt und seine Antworten ersetzen?')) return;
  sheet.length = 0; fields.length = 0; selId = null; status('Blatt wird geladen …');
  try {
    for (const file of files) {
      if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        const lib = window.pdfjsLib || window['pdfjs-dist/build/pdf'];
        lib.GlobalWorkerOptions.workerSrc ||= URL.createObjectURL(new Blob([$('#pdf-worker').textContent], { type: 'text/javascript' }));
        const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
        for (let p = 1; p <= Math.min(doc.numPages, 30); p++) {
          status(`PDF-Seite ${p} von ${doc.numPages} …`);
          const page = await doc.getPage(p), v1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 1800 / Math.max(v1.width, v1.height) });
          const c = pageCanvas(vp.width, vp.height); await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; await addCanvasPage(c);
        }
      } else {
        const url = URL.createObjectURL(file);
        try { const img = await loadImage(url), s = Math.min(1, 2000 / Math.max(img.width, img.height)), c = pageCanvas(img.width * s, img.height * s); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); await addCanvasPage(c); }
        finally { URL.revokeObjectURL(url); }
      }
    }
    status(`${sheet.length} ${sheet.length === 1 ? 'Seite' : 'Seiten'} geladen.${sample ? ' Länge und Niveau wählen, dann „Ausfüllen“.' : ''}`);
  } catch (e) { status('Diese Datei konnte nicht gelesen werden.', true); }
  buildSheet();
}
function detectLines(P, bx, by, bw, bh) {
  const x0 = Math.max(0, Math.round(bx)), x1 = Math.min(P.w, Math.round(bx + bw)), y0 = Math.max(0, Math.round(by - bh * .1)), y1 = Math.min(P.h, Math.round(by + bh * 1.15)), out = [];
  let run = null;
  for (let y = y0; y < y1; y++) {
    let dark = 0; for (let x = x0; x < x1; x += 2) if (P.lum[y * P.w + x] < 150) dark++;
    if (dark * 2 > (x1 - x0) * .5) { if (run && y - run[1] <= 2) run[1] = y; else { if (run) out.push(run); run = [y, y]; } }
  }
  if (run) out.push(run);
  return out.filter(([a, b]) => b - a < 12).map(([a, b]) => (a + b) / 2);
}
// Neue Seiten für Aufgaben ohne Platz auf dem Blatt
const ruledBase = (P, i) => P.ruled.top + i * P.ruled.gap;
function ruledLines(P, by, bh) { const out = []; for (let i = 0; ; i++) { const y = ruledBase(P, i); if (y > by + bh + 2) break; if (y > by) out.push(y); } return out; }
async function paperPage(kind) {
  const w = 1240, h = 1754, c = pageCanvas(w, h), x = c.getContext('2d'), grid = kind === 'grid', step = 29;
  x.strokeStyle = grid ? '#c6d2dd' : '#b4c4d1'; x.lineWidth = grid ? 1.2 : 1.6; x.beginPath();
  if (grid) { for (let y = step; y < h; y += step) { x.moveTo(0, y); x.lineTo(w, y); } for (let X = step / 2; X < w; X += step) { x.moveTo(X, 0); x.lineTo(X, h); } }
  else for (let y = 150; y < h - 80; y += 56) { x.moveTo(0, y); x.lineTo(w, y); }
  x.stroke(); await addCanvasPage(c, false);
  const P = sheet[sheet.length - 1]; P.ruled = grid ? { top: step * 5, gap: step * 2, last: h - step * 3 } : { top: 150, gap: 56, last: h - 80 }; return sheet.length - 1;
}
async function addExtraPages(extras) {
  if (!extras.length) return 0;
  const pick = $('#opt-paper').value, kind = pick !== 'auto' ? pick : extras.filter((e) => e.math).length * 2 >= extras.length ? 'grid' : 'lined';
  let page = -1, line = 0, count = 0;
  for (const e of extras) {
    const steps = Array.isArray(e.steps) ? e.steps.map(String).filter(Boolean) : [];
    const body = steps.length ? steps.map((t) => t.includes('$') || !e.math ? t : `$${t}$`).join('\n') : String(e.answer ?? '');
    const text = `Nr. ${String(e.nr ?? count + 1).slice(0, 12)}\n${body}`.slice(0, 4000);
    if (page < 0) page = await paperPage(kind);
    let P = sheet[page], size = P.ruled.gap * .36;
    const need = wrap(text, size, P.w * .84 - size * .3, 1).reduce((n, r) => n + Math.max(1, Math.ceil((r.asc + r.desc) / (P.ruled.gap * 1.05))), 0);
    const room = Math.floor((P.ruled.last - P.ruled.top) / P.ruled.gap) + 1;
    if (line > 0 && line + need > room) { page = await paperPage(kind); P = sheet[page]; line = 0; }
    const by = ruledBase(P, line) - P.ruled.gap * .7, bh = (need - 1) * P.ruled.gap + P.ruled.gap * .9;
    fields.push({ id: 'f' + (++fieldSeq), page, type: 'lines', task: 'Nr. ' + (e.nr ?? count + 1) + ' (neues Blatt)', text, x: .08, y: by / P.h, w: .84, h: Math.min(1 - by / P.h, bh / P.h), uncertain: !!e.uncertain, scale: 1 });
    line += need + 1; count++;
  }
  return count;
}
function measureWord(tok, size, rng) {
  if (tok[0] === '$') { const m = mathBox(tok.slice(1, -1), size, rng); return { w: m.w + size * .12, asc: m.asc, desc: m.desc, items: [{ m, x: 0 }] }; }
  let x = 0; const items = []; for (const c of tok) { const g = glyphAt(c, size, rng); items.push({ g, x }); x += g.width + g.gap; }
  return { w: x, asc: size * 1.7, desc: size * .5, items };
}
function wrap(text, size, maxW, seed) {
  const rng = randomFactory(seed), s = state.settings, space = size * .4 * s.wordSpacing / 100 * s.width / 100, rows = [];
  for (const line of text.split('\n')) {
    let row = { items: [], w: 0, asc: size * 1.7, desc: size * .5 }, gap = false;
    for (const tok of line.match(/\$[^$]+\$|[^\s$]+|\s+/g) || []) {
      if (/^\s+$/.test(tok)) { gap = row.items.length > 0; continue; }
      const word = measureWord(tok, size, rng); let x = row.w + (gap ? space : 0);
      if (row.items.length && x + word.w > maxW) { rows.push(row); row = { items: [], w: 0, asc: size * 1.7, desc: size * .5 }; x = 0; }
      for (const it of word.items) row.items.push({ ...it, x: x + it.x });
      row.w = x + word.w; row.asc = Math.max(row.asc, word.asc); row.desc = Math.max(row.desc, word.desc); gap = false;
    }
    rows.push(row);
  }
  return rows;
}
function layoutField(f, P) {
  const bx = f.x * P.w, by = f.y * P.h, bw = f.w * P.w, bh = f.h * P.h, seed = state.settings.seed ^ [...f.id].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0) | 0, 0);
  const text = f.type === 'math' ? f.text.split('\n').map((l) => l.includes('$') || !l.trim() ? l : `$${l}$`).join('\n') : f.text;
  const lines = P.ruled ? ruledLines(P, by, bh) : ['table', 'box'].includes(f.type) ? [] : detectLines(P, bx, by, bw, bh);
  const lineGap = lines.length > 1 ? Math.max(8, (lines[lines.length - 1] - lines[0]) / (lines.length - 1)) : 0;
  let size = (lines.length > 1 ? lineGap * .36 : f.type === 'box' ? bh * .45 : Math.min(P.w * .013, bh * (f.type === 'gap' || lines.length ? .5 : .4))) * (f.scale || 1);
  let rows, placed;
  for (let tries = 0; tries < 8; tries++, size *= .88) {
    rows = wrap(text, size, Math.max(size * 3, bw - size * .3), seed); placed = [];
    if (lines.length) {
      const at = (i) => i < lines.length ? lines[i] : lines[lines.length - 1] + (i - lines.length + 1) * (lineGap || size * 2.6);
      let idx = 0; for (const r of rows) { const span = lineGap ? Math.max(1, Math.ceil((r.asc + r.desc) / (lineGap * 1.05))) : 1; idx += span; placed.push(at(idx - 1) - size * .08); }
      if (idx <= Math.max(1, lines.length) || size < P.w * .006) break;
    } else {
      const total = rows.reduce((n, r) => n + r.asc + r.desc, 0) + (rows.length - 1) * size * .6;
      let y = f.type === 'gap' ? by + bh * .8 - rows[0].asc : by + Math.max(0, (bh - total) / 2);
      for (const r of rows) { placed.push(y + r.asc); y += r.asc + r.desc + size * .6; }
      if (total <= bh * 1.05 || size < P.w * .006) break;
    }
  }
  const x0 = bx + size * .15;
  return { size, rows: rows.map((r, i) => ({ ...r, y: placed[i], x: f.type === 'box' ? bx + (bw - r.w) / 2 : x0 })) };
}
function drawFields(ctx, i) {
  const P = sheet[i], k = P.w / 794;
  for (const f of fields) if (f.page === i && f.text) {
    const L = layoutField(f, P);
    for (const r of L.rows) for (const it of r.items) it.m ? drawMath(ctx, it.m, r.x + it.x, r.y, k) : drawGlyphAt(ctx, it.g, r.x + it.x, r.y, L.size, k);
  }
}
function buildSheet() {
  const host = $('#sheet-pages'); host.replaceChildren();
  sheet.forEach((P, i) => {
    const el = document.createElement('div'); el.className = 'sheet-page'; el.dataset.i = i;
    const img = document.createElement('img'); img.src = P.url; img.alt = `Seite ${i + 1}`;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', `0 0 ${P.w} ${P.h}`); svg.setAttribute('preserveAspectRatio', 'none');
    const frames = document.createElement('div'); frames.className = 'frames';
    el.append(img, svg, frames); host.append(el); P.el = el; renderPage(i);
  });
  $('#sheet-empty').hidden = !!sheet.length; showEditor();
}
const frameStyle = (el, f) => Object.assign(el.style, { left: f.x * 100 + '%', top: f.y * 100 + '%', width: f.w * 100 + '%', height: f.h * 100 + '%' });
function renderPage(i) {
  const P = sheet[i]; if (!P?.el) return;
  const vp = new VectorPage(); drawFields(vp, i); P.el.querySelector('svg').innerHTML = vp.svg(P.w, P.h, `sp${i}-`);
  if (drag) return;
  const frames = P.el.querySelector('.frames'); frames.replaceChildren();
  if (P.cover && $('#cover-on').checked) {
    const el = document.createElement('div'); el.className = 'ffield cover sel'; el.dataset.cover = '1'; el.setAttribute('aria-label', 'Weiße Box, deckt Hinweise ab');
    const grip = document.createElement('span'); grip.className = 'fgrip'; el.append(grip); frameStyle(el, P.cover); frames.append(el);
  }
  for (const f of fields.filter((f) => f.page === i)) {
    const el = document.createElement('div'); el.className = 'ffield'; el.dataset.id = f.id; el.tabIndex = 0;
    el.classList.toggle('sel', f.id === selId); el.classList.toggle('unsure', f.uncertain);
    el.setAttribute('aria-label', `${f.task || 'Feld'}: ${f.text}`);
    const grip = document.createElement('span'); grip.className = 'fgrip'; el.append(grip); frameStyle(el, f); frames.append(el);
  }
}
let inkFrame = 0;
const renderSoon = (i) => { cancelAnimationFrame(inkFrame); inkFrame = requestAnimationFrame(() => renderPage(i)); };
const selected = () => fields.find((f) => f.id === selId);
function select(id) { selId = id; $$('.ffield').forEach((el) => el.classList.toggle('sel', el.dataset.id === id)); showEditor(); }
function showEditor() {
  const f = selected(); $('#field-editor').hidden = !f; if (!f) return;
  $('#fe-task').textContent = f.task || 'Feld'; if (document.activeElement !== $('#fe-text')) $('#fe-text').value = f.text; $('#fe-unsure').checked = f.uncertain;
}
const TYPES = ['gap', 'lines', 'table', 'box', 'math'], num = (v, d) => Math.min(1, Math.max(0, Number.isFinite(+v) ? +v : d));
function cleanField(f, offset) {
  const type = TYPES.includes(f?.type) ? f.type : 'lines', steps = Array.isArray(f?.steps) ? f.steps.map(String).filter(Boolean) : [];
  return { id: 'f' + (++fieldSeq), page: Math.min(sheet.length - 1, Math.max(0, offset + (parseInt(f?.page, 10) || 1) - 1)), type, task: String(f?.task || '').slice(0, 200),
    text: (type === 'math' && steps.length ? steps.join('\n') : String(f?.answer ?? '')).slice(0, 4000), x: num(f?.x, .1), y: num(f?.y, .1), w: Math.max(.01, num(f?.w, .3)), h: Math.max(.008, num(f?.h, .04)), uncertain: !!f?.uncertain, scale: 1 };
}
const fillPrompt = (from, count) => `Du füllst ein Schul-Arbeitsblatt aus. Die ${count} Bilder sind die Seiten ${from + 1} bis ${from + count} in dieser Reihenfolge.
Finde JEDE Stelle, an der ein Schüler etwas hinschreiben oder ankreuzen soll, und beantworte sie richtig.
Antwortlänge: ${$('#opt-length').value}. Niveau: ${$('#opt-level').value}. Schreibe auf Deutsch wie ein Schüler, ohne Markdown.
Antworte NUR mit JSON in genau dieser Form:
{"fields":[{"page":1,"type":"lines","task":"kurze Aufgabe","answer":"Antworttext","steps":[],"x":0.08,"y":0.31,"w":0.84,"h":0.09,"uncertain":false}]}
Regeln:
- page: Bildnummer, ab 1. x,y = linke obere Ecke, w,h = Breite und Höhe des Schreibbereichs, alles relativ zur Bildbreite bzw. Bildhöhe (0 bis 1). Möglichst genau.
- type "gap": Lückentext, Bereich = nur die Lücke. type "lines": Frage mit Schreiblinien, Bereich umfasst alle zugehörigen Linien (die Linien liegen im Bereich). type "table": EINE Tabellenzelle je Feld. type "box": Kästchen zum Ankreuzen, answer "X", Bereich = das Kästchen. type "math": Rechnung.
- Mathe: steps = Rechenweg, eine Zeile pro Schritt, letzte Zeile das Ergebnis. Formeln in LaTeX: \\frac{3}{4}, x^{2}, \\sqrt{16}, \\pi, \\cdot. In anderen Feldern Formeln zwischen $...$ setzen.
- Keine Felder für bereits ausgefüllte Stellen oder Überschriften.
- Aufgaben OHNE Platz zum Schreiben auf dem Blatt (nur eine Aufgabenstellung, z. B. „Beschreibe …“, „Berechne im Heft …“) kommen NICHT in fields, sondern in "extra": {"nr":"3a","task":"kurze Aufgabe","answer":"Antworttext","steps":[],"math":false,"uncertain":false}. nr = Aufgabennummer vom Blatt. Bei Rechnungen math true und steps = Rechenweg in LaTeX, eine Zeile pro Schritt.
- Gesamtform: {"fields":[...],"extra":[...]}
- uncertain: true, wenn du dir bei der Antwort oder der Position nicht sicher bist.`;
async function runFill() {
  if (!sample) return;
  if (!sheet.length) { status('Zuerst ein Blatt hochladen.', true); return; }
  const lim = await sample.limits().catch(() => null);
  if (!lim?.images) { status('Bilder können hier nicht an Claude gesendet werden.', true); return; }
  if (fields.length && !confirm('Die vorhandenen Antworten durch neue ersetzen?')) return;
  const max = Math.max(1, lim.images.maxCount || 1), found = [], extras = [], notes = new Set();
  while (sheet.length && sheet[sheet.length - 1].ruled) sheet.pop(); // alte Zusatzseiten weg
  const orig = sheet.length;
  fillCtl = new AbortController(); $('#fill-run').disabled = true; $('#fill-stop').hidden = false;
  try {
    for (let i = 0; i < orig; i += max) {
      const batch = sheet.slice(i, i + max);
      status(orig > max ? `Claude liest Seite ${i + 1} bis ${i + batch.length} von ${orig} …` : 'Claude liest das Blatt …');
      const res = await sample(fillPrompt(i, batch.length), { ...modelOpts(), images: batch.map((p) => p.blob), signal: fillCtl.signal, cache: false });
      const note = modelNote(res); if (note) notes.add(note);
      const data = parseJSON(res.text);
      for (const f of data.fields || []) found.push(cleanField(f, i));
      if (Array.isArray(data.extra)) extras.push(...data.extra);
    }
    fields.splice(0, fields.length, ...found); selId = null;
    const extra = await addExtraPages(extras); buildSheet();
    const unsure = found.filter((f) => f.uncertain).length;
    status(`${found.length} Felder ausgefüllt${extra ? `, ${extra} Aufgaben auf ${sheet.length - orig} neuen Seiten` : ''}${unsure ? `, ${unsure} unsicher (orange)` : ''}. Feld antippen zum Ändern, Griff unten rechts zum Vergrößern. ${[...notes].join(' ')}`);
  } catch (e) { if (e?.code !== 'cancelled') status(aiError(e), true); else status('Abgebrochen.'); }
  finally { $('#fill-run').disabled = false; $('#fill-stop').hidden = true; fillCtl = null; }
}
async function exportSheet(type) {
  if (!sheet.length) { status('Zuerst ein Blatt hochladen.', true); return; }
  try {
    if (type === 'pdf') {
      const doc = await PDFLib.PDFDocument.create(), cache = new Map(); doc.setCreator('Feder');
      for (let i = 0; i < sheet.length; i++) {
        const P = sheet[i], k = 595.28 / P.w, page = doc.addPage([P.w * k, P.h * k]);
        page.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(k, 0, 0, -k, 0, P.h * k));
        const vp = new VectorPage(); vp.drawImage({ src: P.url }, 0, 0, P.w, P.h); drawFields(vp, i); await vp.toPDF(doc, page, cache);
        page.pushOperators(PDFLib.popGraphicsState());
      }
      await download(new Blob([await doc.save()], { type: 'application/pdf' }), 'Arbeitsblatt.pdf');
    } else {
      const P = sheet[sheetPage] || sheet[0], c = pageCanvas(P.w, P.h), ctx = c.getContext('2d');
      ctx.drawImage(P.el.querySelector('img'), 0, 0, P.w, P.h); drawFields(ctx, sheet.indexOf(P));
      await download(await canvasBlob(c, 'image/png'), `Arbeitsblatt-Seite-${sheet.indexOf(P) + 1}.png`);
    }
  } catch { status('Export fehlgeschlagen.', true); }
}
// GoodNotes: je Seite eine Datei, Blatt als Hintergrund, Antworten als radierbare Tinte.
class StrokeRecorder extends VectorPage {
  constructor(pt) { super(); this.pt = pt; this.out = []; this.skipped = 0; }
  traceStrokes(lines, pen) {
    const [a, b, c, d, e, f] = this.matrix, scale = Math.sqrt(Math.abs(a * d - b * c)), rgb = [1, 3, 5].map((i) => parseInt(state.settings.ink.slice(i, i + 2), 16) / 255);
    for (const pts of lines) this.out.push({ width: pen * scale * this.pt, color: rgb, points: pts.map(([x, y]) => [(a * x + c * y + e) * this.pt, (b * x + d * y + f) * this.pt]) });
  }
  fillText() { this.skipped++; }
}
async function exportSheetGoodNotes() {
  if (!sheet.length) { status('Zuerst ein Blatt hochladen.', true); return; }
  let skipped = 0;
  try {
    for (let i = 0; i < sheet.length; i++) {
      const P = sheet[i], PT = 595.28 / P.w, rec = new StrokeRecorder(PT); drawFields(rec, i); skipped += rec.skipped;
      const bg = await PDFLib.PDFDocument.create(), page = bg.addPage([P.w * PT, P.h * PT]);
      page.drawImage(await bg.embedJpg(P.url), { x: 0, y: 0, width: P.w * PT, height: P.h * PT });
      const blob = await GoodNotesExport.build({ title: 'Arbeitsblatt' + (sheet.length > 1 ? ' Seite ' + (i + 1) : ''), widthPt: P.w * PT, heightPt: P.h * PT, pages: [rec.out], paperPdf: new Uint8Array(await bg.save()) });
      status(sheet.length > 1 ? `GoodNotes: Seite ${i + 1} von ${sheet.length} …` : '');
      await download(blob, `Arbeitsblatt${sheet.length > 1 ? '-Seite-' + (i + 1) : ''}.goodnotes`);
    }
    if (skipped) status(`${skipped} Zeichen in Beispielschrift fehlen in GoodNotes. Zeichne sie unter „Handschrift“.`);
  } catch { status('GoodNotes-Export fehlgeschlagen.', true); }
}
// Bedienung: antippen, verschieben, vergrößern, Feld hinzufügen
const pagesEl = $('#sheet-pages');
pagesEl.addEventListener('pointerdown', (e) => {
  if (pinch) return;
  const pageEl = e.target.closest('.sheet-page'); if (!pageEl) return;
  const i = +pageEl.dataset.i, r = pageEl.getBoundingClientRect(), fr = e.target.closest('.ffield'); sheetPage = i;
  if (adding) {
    const f = { id: 'f' + (++fieldSeq), page: i, type: 'lines', task: 'Eigenes Feld', text: '', x: num((e.clientX - r.left) / r.width - .02, 0), y: num((e.clientY - r.top) / r.height - .02, 0), w: .4, h: .05, uncertain: false, scale: 1 };
    f.w = Math.min(f.w, 1 - f.x); fields.push(f); adding = false; document.body.classList.remove('adding'); selId = f.id; renderPage(i); showEditor(); $('#fe-text').focus(); return;
  }
  if (!fr) { if (selId) select(null); return; }
  e.preventDefault(); select(fr.dataset.cover ? null : fr.dataset.id);
  const cv = !!fr.dataset.cover;
  drag = { cover: cv, f: cv ? sheet[i].cover : selected(), size: !!e.target.closest('.fgrip'), x: e.clientX, y: e.clientY, o: { ...(cv ? sheet[i].cover : selected()) }, r, el: fr, id: e.pointerId, i };
  fr.setPointerCapture(e.pointerId);
});
pagesEl.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = (e.clientX - drag.x) / drag.r.width, dy = (e.clientY - drag.y) / drag.r.height, f = drag.f, o = drag.o;
  if (drag.size) { f.w = Math.max(.02, Math.min(1 - o.x, o.w + dx)); f.h = Math.max(.01, Math.min(1 - o.y, o.h + dy)); }
  else { f.x = Math.max(0, Math.min(1 - o.w, o.x + dx)); f.y = Math.max(0, Math.min(1 - o.h, o.y + dy)); }
  frameStyle(drag.el, f); renderSoon(drag.i);
});
const endDrag = async (e) => { if (drag && e.pointerId === drag.id) { const d = drag, i = d.i; drag = null; if (d.cover) await bake(sheet[i]); renderPage(i); } };
pagesEl.addEventListener('pointerup', endDrag); pagesEl.addEventListener('pointercancel', endDrag);
// Zoomen mit zwei Fingern
let pinch = null; const scroller = $('#sheet-scroll');
const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
function setZoom(z) {
  const fx = (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth, fy = (scroller.scrollTop + scroller.clientHeight / 2) / scroller.scrollHeight;
  zoom = Math.min(4, Math.max(1, z)); pagesEl.style.setProperty('--zoom', zoom);
  scroller.scrollLeft = fx * scroller.scrollWidth - scroller.clientWidth / 2; scroller.scrollTop = fy * scroller.scrollHeight - scroller.clientHeight / 2;
}
scroller.addEventListener('touchstart', (e) => { if (e.touches.length === 2) { pinch = { d: dist(e.touches), z: zoom }; drag = null; } }, { passive: true });
scroller.addEventListener('touchmove', (e) => { if (pinch && e.touches.length === 2) { e.preventDefault(); setZoom(pinch.z * dist(e.touches) / pinch.d); } }, { passive: false });
scroller.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null; });
scroller.addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); setZoom(zoom * (1 - e.deltaY * .01)); } }, { passive: false });
// Bearbeiten
$('#sheet-file').onchange = (e) => { loadSheet([...e.target.files]); e.target.value = ''; };
$('#cover-on').onchange = async () => { for (const P of sheet) if (P.cover) await bake(P); sheet.forEach((_, i) => renderPage(i)); };
$('#fill-run').onclick = runFill;
$('#fill-stop').onclick = () => fillCtl?.abort();
$('#field-add').onclick = () => { if (!sheet.length) { status('Zuerst ein Blatt hochladen.', true); return; } adding = !adding; document.body.classList.toggle('adding', adding); status(adding ? 'Tippe auf die Stelle im Blatt, an der das neue Feld beginnen soll.' : ''); };
$('#sheet-gn').onclick = exportSheetGoodNotes; $('#sheet-pdf').onclick = () => exportSheet('pdf'); $('#sheet-png').onclick = () => exportSheet('png');
$('#fe-text').addEventListener('input', (e) => { const f = selected(); if (f) { f.text = e.target.value; renderSoon(f.page); } });
$('#fe-unsure').onchange = (e) => { const f = selected(); if (f) { f.uncertain = e.target.checked; renderPage(f.page); } };
$('#fe-smaller').onclick = () => { const f = selected(); if (f) { f.scale = (f.scale || 1) / 1.12; renderPage(f.page); } };
$('#fe-bigger').onclick = () => { const f = selected(); if (f) { f.scale = (f.scale || 1) * 1.12; renderPage(f.page); } };
$('#fe-delete').onclick = () => { const f = selected(); if (f) { fields.splice(fields.indexOf(f), 1); selId = null; renderPage(f.page); showEditor(); } };
$('#fe-close').onclick = () => select(null);
$$('[data-ins]').forEach((b) => b.onclick = () => {
  const f = selected(), ta = $('#fe-text'); if (!f) return;
  const at = ta.selectionStart, before = ta.value.slice(0, at), inMath = f.type === 'math' || (before.split('$').length - 1) % 2 === 1;
  const ins = inMath ? b.dataset.ins : `$${b.dataset.ins}$`, cursor = at + (ins.includes('{}') ? ins.indexOf('{}') + 1 : ins.length);
  ta.value = before + ins + ta.value.slice(ta.selectionEnd); ta.setSelectionRange(cursor, cursor); ta.focus(); f.text = ta.value; renderPage(f.page);
});
$$('[data-fill-tab]').forEach((b) => b.onclick = () => { $$('[data-fill-tab]').forEach((x) => x.classList.toggle('active', x === b)); $('#fill-layout').classList.toggle('show-chat', b.dataset.fillTab === 'chat'); });
const baseView = setView;
setView = (v) => { baseView(v); if (v === 'fill') sheet.forEach((_, i) => renderPage(i)); };

/* ---------- Chat ---------- */
let chat = { id: 'c' + Date.now(), title: 'Neuer Chat', messages: [] }, chatList = [], attached = [], chatCtl = null;
const chatCol = () => cloud.db?.collection(`${base()}/chats`);
function bubble(role, text) { const el = document.createElement('div'); el.className = role === 'note' ? 'msg-note' : `msg ${role}`; el.textContent = text; $('#chat-log').append(el); el.scrollIntoView({ block: 'end' }); return el; }
function renderChat() { $('#chat-log').replaceChildren(); if (!chat.messages.length) bubble('note', 'Frag etwas zum Blatt oder allgemein.'); for (const m of chat.messages) bubble(m.role, m.content); }
function renderChatList() {
  const sel = $('#chat-list'); sel.replaceChildren();
  for (const c of [chat, ...chatList.filter((c) => c.id !== chat.id)]) { const o = document.createElement('option'); o.value = c.id; o.textContent = c.title; sel.append(o); }
  sel.value = chat.id;
}
async function loadChats() {
  try {
    const snap = await chatCol().orderBy('updated', 'desc').limit(30).get();
    chatList = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (!chat.messages.length && chatList[0]) { chat = structuredClone(chatList[0]); renderChat(); }
  } catch {}
  renderChatList();
}
async function saveChat() {
  chat.updated = Date.now(); const data = { title: chat.title, updated: chat.updated, messages: chat.messages };
  while (JSON.stringify(data).length > 200000 && data.messages.length > 2) data.messages = data.messages.slice(2);
  const i = chatList.findIndex((c) => c.id === chat.id); if (i >= 0) chatList.splice(i, 1); chatList.unshift({ id: chat.id, ...structuredClone(data) }); renderChatList();
  try { await chatCol()?.doc(chat.id).set(data); } catch { bubble('note', 'Der Verlauf konnte nicht gespeichert werden.'); }
}
$('#chat-new').onclick = () => { chatCtl?.abort(); chat = { id: 'c' + Date.now(), title: 'Neuer Chat', messages: [] }; renderChat(); renderChatList(); };
$('#chat-list').onchange = (e) => { const c = chatList.find((x) => x.id === e.target.value); if (c) { chatCtl?.abort(); chat = structuredClone(c); renderChat(); } };
$('#chat-file').onchange = (e) => { attached.push(...e.target.files); e.target.value = ''; renderAttach(); };
function renderAttach() {
  $('#chat-attach').replaceChildren(...attached.map((f, i) => { const img = document.createElement('img'); img.src = URL.createObjectURL(f); img.alt = 'Angehängtes Bild, antippen zum Entfernen'; img.onclick = () => { attached.splice(i, 1); renderAttach(); }; return img; }));
}
$('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chat-form').requestSubmit(); } });
$('#chat-stop').onclick = () => chatCtl?.abort();
$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault(); if (!sample || chatCtl) return;
  const text = $('#chat-input').value.trim(); if (!text && !attached.length) return;
  const own = attached.splice(0), withSheet = $('#chat-sheet').checked && sheet.length > 0;
  let images = [...own, ...(withSheet ? sheet.map((p) => p.blob) : [])];
  if (images.length) { const lim = await sample.limits().catch(() => null); images = lim?.images ? images.slice(0, lim.images.maxCount) : []; if (!lim?.images) bubble('note', 'Bilder können hier nicht gesendet werden, nur Text.'); }
  const content = (text || 'Was siehst du auf dem Bild?') + (own.length ? ` [${own.length} Bild${own.length > 1 ? 'er' : ''} angehängt]` : '');
  chat.messages.push({ role: 'user', content }); if (chat.title === 'Neuer Chat') chat.title = content.slice(0, 40);
  $('#chat-input').value = ''; renderAttach(); bubble('user', content);
  const answer = bubble('assistant', 'Denkt nach …');
  const rules = `Du bist ein geduldiger Lernhelfer in der Handschrift-App „feder“. Antworte auf Deutsch, klar und passend zur Frage, ohne Markdown und ohne LaTeX. Schreibe Formeln gut lesbar als Text, z. B. 3/4 + 1/2, x², √16, π · r².`
    + (own.length ? `\nZur letzten Nachricht gehören die ersten ${Math.min(own.length, images.length)} angehängten Bilder.` : '')
    + (sheet.length ? `\nEs ist ein Arbeitsblatt mit ${sheet.length} Seite(n) geladen${withSheet ? ', die Seiten sind als Bilder angehängt' : ''}. Aktuelle Antworten darauf:\n` + fields.map((f) => `Seite ${f.page + 1} · ${f.task}: ${f.text}`).join('\n').slice(0, 8000) : '');
  const turns = chat.messages.slice(-30); while (turns[0]?.role === 'assistant') turns.shift();
  chatCtl = new AbortController(); $('#chat-send').hidden = true; $('#chat-stop').hidden = false;
  try {
    const res = await sample([{ role: 'user', content: rules }, ...turns], { ...modelOpts(), ...(images.length ? { images } : {}), signal: chatCtl.signal, cache: false, onText: ({ text }) => { answer.textContent = text; answer.scrollIntoView({ block: 'end' }); } });
    chat.messages.push({ role: 'assistant', content: res.text });
    const note = modelNote(res); if (note) bubble('note', note); if (res.truncated) bubble('note', 'Die Antwort wurde gekürzt.');
    saveChat();
  } catch (err) {
    if (err?.text && err.code !== 'refused') { answer.textContent = err.text; chat.messages.push({ role: 'assistant', content: err.text }); } else answer.remove();
    if (err?.code !== 'cancelled') bubble('note', aiError(err));
    saveChat();
  } finally { chatCtl = null; $('#chat-send').hidden = false; $('#chat-stop').hidden = true; }
});
renderChatList();
}
