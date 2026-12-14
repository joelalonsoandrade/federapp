// Baut aus der bestehenden Website (netlify-drop/) plus den Artifact-Ergänzungen
// eine einzige HTML-Datei: dist/feder-claude.html. Aufruf: node artifact/build.cjs
'use strict';
const fs = require('fs'), path = require('path');
const SRC = path.join(__dirname, '..', 'netlify-drop'), HERE = __dirname;
const read = (p) => fs.readFileSync(p, 'utf8');
const b64 = (p) => fs.readFileSync(p).toString('base64');
const js = (code) => `<script>${code.replace(/<\/script/gi, '<\\/script')}</script>`;

for (const f of ['pdf.min.js', 'pdf.worker.min.js']) if (!fs.existsSync(path.join(HERE, 'vendor', f))) {
  fs.mkdirSync(path.join(HERE, 'vendor'), { recursive: true });
  require('child_process').execSync(`curl -sSfL -o "${path.join(HERE, 'vendor', f)}" https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/${f}`);
}
let html = read(path.join(SRC, 'index.html'));
const css = (file) => read(path.join(SRC, file)).replace(/url\((fonts\/[^)]+\.woff2)\)/g,
  (_, f) => `url(data:font/woff2;base64,${b64(path.join(SRC, f))})`);

html = html
  .replace(/<link rel="icon"[^>]*>/, `<link rel="icon" href="data:image/svg+xml;base64,${b64(path.join(SRC, 'icon.svg'))}">`)
  .replace(/<link rel="preload"[^>]*>\n?/, '')
  .replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, f) => `<style>${css(f)}</style>`)
  .replace(/\s*<script src="[^"]+" defer><\/script>/g, '')
  .replace('<title>feder</title>', '<title>feder</title>\n  <meta name="claude:search" content="Handschrift-App: getippter Text wird in eigener, selbst gezeichneter Handschrift auf liniertes, kariertes oder blankes Papier gesetzt. Arbeitsblätter als Foto oder PDF hochladen, von Claude ausfüllen lassen und in Handschrift exportieren, mit Chat daneben. Helles Liquid-Glass-Design für iPad und iPhone.">')
  .replace('</head>', () => `<style>${read(path.join(HERE, 'addon.css'))}</style>\n</head>`);

const addonHtml = read(path.join(HERE, 'addon.html'));
const part = (name) => addonHtml.split(`<!-- ${name} -->`)[1].split('<!-- end -->')[0];
html = html
  .replace('<button data-view="archive">', () => part('nav') + '<button data-view="archive">')
  .replace('<button data-group="needed">', () => part('group') + '<button data-group="needed">')
  .replace('</main>', () => part('view') + '</main>');

const glyphFile = process.env.FEDER_GLYPHS || path.join(HERE, 'handschrift.json');
let embedded = 'null';
if (fs.existsSync(glyphFile)) {
  const data = JSON.parse(read(glyphFile));
  embedded = JSON.stringify({ glyphs: data.glyphs || data.current?.glyphs || {}, settings: data.settings || data.current?.settings || null }).replace(/</g, '\\u003c');
  console.log('Handschrift eingebettet:', Object.keys(JSON.parse(embedded).glyphs).length, 'Zeichen');
} else console.log('Keine artifact/handschrift.json, baue ohne eingebettete Handschrift.');

const scripts = ['vendor/pdf-lib.min.js', 'vector.js', 'textboxes.js', 'archive.js', 'goodnotes.js', 'app.js', 'ui.js']
  .map((f) => js(read(path.join(SRC, f)))).join('\n');
html = html.replace('</body>', () => [
  `<script>window.FEDER_EMBEDDED=${embedded};</script>`, scripts,
  js(read(path.join(HERE, 'vendor/pdf.min.js'))),
  `<script type="text/plain" id="pdf-worker">${read(path.join(HERE, 'vendor/pdf.worker.min.js')).replace(/<\/script/gi, '<\\/script')}</script>`,
  js(read(path.join(HERE, 'addon.js'))), '</body>'].join('\n'));

fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
const out = process.env.FEDER_OUT || path.join(HERE, 'dist', 'feder-claude.html');
fs.writeFileSync(out, html.replace(/\uFFFD/g, '\\uFFFD')); // nur in JS-Strings vorhanden
console.log(out, (html.length / 1048576).toFixed(2), 'MB');
