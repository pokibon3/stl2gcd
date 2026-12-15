// Build single-stroke fonts for the title text into public/fonts/:
//   hershey.json  Hershey Sans 1-stroke (fonts/HersheySans1.svg, OFL)
//                 { ch: [advance, [[x,y,x,y...], ...]] }  units 1000/em, y up, baseline 0
//   kanjivg.json  KanjiVG stroke centre lines (@madcat/kanjivg, CC BY-SA 3.0)
//                 { ch: [[x,y,...], ...] }  ints = 109-unit box * 4, y down
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const out = new URL('public/fonts/', root);
mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- SVG path -> polylines
function pathPolylines(d, seg) {
  const toks = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const res = [];
  let cur = [];
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '', lcx = 0, lcy = 0, lastCmd = '';
  let i = 0;
  const num = () => parseFloat(toks[i++]);
  const flush = () => { if (cur.length >= 4) res.push(cur); cur = []; };
  const lineTo = (nx, ny) => { if (!cur.length) cur.push(x, y); cur.push(nx, ny); x = nx; y = ny; };
  const cubic = (x1, y1, x2, y2, x3, y3) => {
    const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
    const n = Math.max(2, Math.min(24, Math.ceil(len / seg)));
    const x0 = x, y0 = y;
    if (!cur.length) cur.push(x, y);
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      cur.push(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
               u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
    }
    x = x3; y = y3; lcx = x2; lcy = y2;
  };
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': { flush(); x = num() + ox; y = num() + oy; sx = x; sy = y; cmd = rel ? 'l' : 'L'; break; }
      case 'L': lineTo(num() + ox, num() + oy); break;
      case 'H': lineTo(num() + ox, y); break;
      case 'V': lineTo(x, num() + oy); break;
      case 'C': { const a = num() + ox, b = num() + oy, c = num() + ox, d2 = num() + oy, e = num() + ox, f = num() + oy; cubic(a, b, c, d2, e, f); break; }
      case 'S': {
        const r1x = /[CS]/i.test(lastCmd) ? 2 * x - lcx : x, r1y = /[CS]/i.test(lastCmd) ? 2 * y - lcy : y;
        const c = num() + ox, d2 = num() + oy, e = num() + ox, f = num() + oy;
        cubic(r1x, r1y, c, d2, e, f);
        break;
      }
      case 'Z': lineTo(sx, sy); flush(); break;
      default: throw new Error('unsupported path command ' + cmd);
    }
    lastCmd = cmd;
  }
  flush();
  return res;
}

function rdp(pl, tol) {
  const n = pl.length / 2;
  if (n <= 2) return pl;
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  const st = [0, n - 1];
  while (st.length) {
    const b = st.pop(), a = st.pop();
    const ax = pl[a * 2], ay = pl[a * 2 + 1], dx = pl[b * 2] - ax, dy = pl[b * 2 + 1] - ay;
    const L = Math.hypot(dx, dy) || 1e-9;
    let best = -1, bi = -1;
    for (let k = a + 1; k < b; k++) {
      const d = Math.abs((pl[k * 2] - ax) * dy - (pl[k * 2 + 1] - ay) * dx) / L;
      if (d > best) { best = d; bi = k; }
    }
    if (best > tol) { keep[bi] = 1; st.push(a, bi, bi, b); }
  }
  const o = [];
  for (let k = 0; k < n; k++) if (keep[k]) o.push(pl[k * 2], pl[k * 2 + 1]);
  return o;
}

// ---------------------------------------------------------------- Hershey
const hs = readFileSync(new URL('fonts/HersheySans1.svg', root), 'utf8');
const ent = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const latin = {};
for (const m of hs.matchAll(/<glyph\b([^>]*)\/?>/g)) {
  const u = m[1].match(/unicode="([^"]*)"/);
  if (!u) continue;
  const ch = ent(u[1]);
  const adv = parseFloat(m[1].match(/horiz-adv-x="([^"]*)"/)[1]);
  const d = m[1].match(/\sd="([^"]*)"/);
  latin[ch] = [adv, d ? pathPolylines(d[1], 20).map((pl) => pl.map((v) => Math.round(v))) : []];
}
writeFileSync(new URL('hershey.json', out), JSON.stringify(latin));
console.log(`hershey.json: ${Object.keys(latin).length} glyphs`);

// ---------------------------------------------------------------- KanjiVG
const kdir = new URL('node_modules/@madcat/kanjivg/dist/main/', root);
if (!existsSync(kdir)) {
  console.warn('KanjiVG not installed (npm install): kanji titles unavailable');
} else {
  const kanji = {};
  let pts = 0;
  for (const f of readdirSync(kdir)) {
    const m = f.match(/^([0-9a-f]{5})\.svg$/);
    if (!m) continue;
    const ch = String.fromCodePoint(parseInt(m[1], 16));
    const svg = readFileSync(new URL(f, kdir), 'utf8');
    const strokes = [];
    for (const d of svg.matchAll(/<path\b[^>]*?\sd="([^"]*)"/g)) {
      for (const pl of pathPolylines(d[1], 1.5)) {
        const s = rdp(pl, 0.15).map((v) => Math.round(v * 4));
        strokes.push(s);
        pts += s.length / 2;
      }
    }
    if (strokes.length) kanji[ch] = strokes;
  }
  writeFileSync(new URL('kanjivg.json', out), JSON.stringify(kanji));
  console.log(`kanjivg.json: ${Object.keys(kanji).length} glyphs, ${pts} points`);
}
for (const f of ['OFL.txt', 'KanjiVG-COPYING.txt']) copyFileSync(new URL('fonts/' + f, root), new URL(f, out));
