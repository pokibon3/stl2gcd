import { prepareMesh, generateLines, type MeshData, type LineOptions } from '../src/core/lines.ts';
import { layoutPaths, generateGcode, computeStats, polyLength, clipPolyline, type LayoutSettings } from '../src/core/plot.ts';
import { PRESETS, profileFromPrinterCfg } from '../src/core/profiles.ts';
import { readFileSync, existsSync } from 'node:fs';
import { textPolylines, textBlock, needsKanji } from '../src/core/text.ts';
import { parsePath, parseTransform } from '../src/core/svg.ts';
import { imageToLines, IMAGE_DEFAULTS, rgbaToGray, type GrayImage } from '../src/core/image.ts';

let fails = 0;
const ok = (c: boolean, msg: string) => { console.log((c ? 'ok   ' : 'FAIL ') + msg); if (!c) fails++; };
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number[] {
  const v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const out: number[] = [];
  for (const t of f) for (const i of t) out.push(...v[i]);
  return out;
}
const mesh = (arr: number[]): MeshData => ({ positions: Float32Array.from(arr), index: null, faceIds: null });
const opts: LineOptions = { silhouette: true, creases: true, creaseAngle: 30, useBrepEdges: true, tangentEdges: false, boundary: true,
  contours: false, contourAxes: [2], contourStep: 1, wireframe: false, wireFlat: 1, hidden: true, resolution: 1024, hiddenTol: 2 };
const total = (pls: Float64Array[]) => pls.reduce((s, p) => s + polyLength(p), 0);

// cube 10mm, top view: square outline, perimeter 40
let pm = prepareMesh(mesh(box(0,0,0,10,10,10)));
ok(pm.triCount === 12 && pm.edgeCount === 18, `cube welded: ${pm.triCount} tris ${pm.edgeCount} edges`);
let r = generateLines(pm, { dir: [0,0,-1], up: [0,1,0] }, opts);
ok(near(total(r.polylines), 40, 0.2), `top view length ${total(r.polylines).toFixed(3)} ≈ 40 (diagonal creases hidden by angle)`);
ok(r.polylines.length === 1, `top view is one closed polyline (${r.polylines.length})`);

// iso view: 9 visible edges of 10mm (3 hidden)
r = generateLines(pm, { dir: [-1,1,-1], up: [0,0,1] }, opts);
// projected lengths: edges are 10*sqrt(2/3) each in isometric
const e = 10 * Math.sqrt(2/3);
ok(near(total(r.polylines), 9 * e, 0.5), `iso hidden: ${total(r.polylines).toFixed(2)} ≈ ${(9*e).toFixed(2)}`);
r = generateLines(pm, { dir: [-1,1,-1], up: [0,0,1] }, { ...opts, hidden: false });
ok(near(total(r.polylines), 12 * e, 0.01), `iso no hidden: ${total(r.polylines).toFixed(2)} ≈ ${(12*e).toFixed(2)}`);

// front view: small box hidden behind big box
pm = prepareMesh(mesh([...box(0,0,0,10,10,10), ...box(3,20,3,6,23,6)]));
r = generateLines(pm, { dir: [0,1,0], up: [0,0,1] }, opts);
ok(near(total(r.polylines), 40, 0.3), `occluded box removed: ${total(r.polylines).toFixed(2)} ≈ 40`);
// partially occluded: box sticking out above
pm = prepareMesh(mesh([...box(0,0,0,10,10,10), ...box(3,20,5,6,23,15)]));
r = generateLines(pm, { dir: [0,1,0], up: [0,0,1] }, opts);
ok(near(total(r.polylines), 40 + 5 + 5 + 3, 0.4), `partial occlusion: ${total(r.polylines).toFixed(2)} ≈ 53`);

// contours on a cube from the front: horizontal lines z=0.5..9.5 (10 lines) width 10 -> 100 + outline 40
pm = prepareMesh(mesh(box(0,0,0,10,10,10)));
r = generateLines(pm, { dir: [0,1,0], up: [0,0,1] }, { ...opts, contours: true, contourStep: 1 });
ok(near(total(r.polylines), 140, 0.5), `contours front: ${total(r.polylines).toFixed(2)} ≈ 140`);

// stl2svg-style options
{
  const cube = prepareMesh(mesh(box(0,0,0,10,10,10)));
  const front = { dir: [0,1,0] as [number,number,number], up: [0,0,1] as [number,number,number] };
  // 4 slices evenly: z = 2,4,6,8 -> 4 * 10 + outline 40
  let q = generateLines(cube, front, { ...opts, contours: true, contourCount: 4 });
  ok(q.counts.contour > 0 && near(total(q.polylines), 80, 0.5), `contour count 4: ${total(q.polylines).toFixed(2)} ≈ 80`);
  // iso, hidden on for outline but off for slices: back slices are drawn too
  const iso = { dir: [-1,1,-1] as [number,number,number], up: [0,0,1] as [number,number,number] };
  const a1 = total(generateLines(cube, iso, { ...opts, creases: false, silhouette: false, boundary: false, contours: true, contourCount: 3 }).polylines);
  const a2 = total(generateLines(cube, iso, { ...opts, creases: false, silhouette: false, boundary: false, contours: true, contourCount: 3, hiddenContour: false }).polylines);
  ok(a2 > a1 * 1.6, `per-kind hidden: slices hidden ${a1.toFixed(1)} < shown ${a2.toFixed(1)}`);
  // reduced wireframe on a fine sphere has far fewer edges
  const sph: number[] = [];
  const S = 40, R = 10;
  const P = (i: number, j: number) => { const t = Math.PI * i / S, p = 2 * Math.PI * j / S; return [R*Math.sin(t)*Math.cos(p), R*Math.sin(t)*Math.sin(p), R*Math.cos(t)]; };
  for (let i = 0; i < S; i++) for (let j = 0; j < S; j++) { sph.push(...P(i,j), ...P(i+1,j), ...P(i+1,j+1), ...P(i,j), ...P(i+1,j+1), ...P(i,j+1)); }
  const spm = prepareMesh(mesh(sph));
  const w0 = generateLines(spm, iso, { ...opts, wireframe: true, wireFlat: 0 }).counts.wire;
  const w1 = generateLines(spm, iso, { ...opts, wireframe: true, wireReduce: 100 }).counts.wire;
  ok(w1 > 20 && w1 < w0 / 3, `wireframe reduce 100: ${w1} edges (full ${w0})`);
  const w1v = generateLines(spm, iso, { ...opts, silhouette: false, creases: false, wireframe: true, wireReduce: 90 });
  ok(w1v.polylines.length > 0 && total(w1v.polylines) > 50, `reduced wireframe visible after hidden-line removal: ${total(w1v.polylines).toFixed(0)}`);
  // op-art: n lines across the frame, never crossing
  const o = generateLines(spm, { dir: [0,0,-1], up: [0,1,0] }, { ...opts, mode: 'opart', opart: { lines: 30, amplitude: 50, smooth: 4, invert: false, margin: 10 } });
  ok(o.polylines.length === 30, `opart lines: ${o.polylines.length}`);
  let crossed = false;
  const at = (pl: Float64Array, x: number) => { for (let i = 0; i + 2 < pl.length; i += 2) { const xa = pl[i], xb = pl[i+2]; if ((x - xa) * (x - xb) <= 0 && xa !== xb) return pl[i+1] + (pl[i+3]-pl[i+1]) * (x - xa) / (xb - xa); } return NaN; };
  for (let l = 0; l + 1 < o.polylines.length; l++) for (let x = -10; x <= 10; x += 0.5) if (!(at(o.polylines[l], x) < at(o.polylines[l+1], x))) crossed = true;
  ok(!crossed && !!o.info, `opart lines do not cross (amplitude clamped: ${o.info})`);
  const mid = o.polylines[15], edge = o.polylines[0];
  const bump = Math.max(...Array.from({ length: mid.length / 2 }, (_, i) => mid[i*2+1])) - Math.min(...Array.from({ length: mid.length / 2 }, (_, i) => mid[i*2+1]));
  const flat = Math.max(...Array.from({ length: edge.length / 2 }, (_, i) => edge[i*2+1])) - Math.min(...Array.from({ length: edge.length / 2 }, (_, i) => edge[i*2+1]));
  ok(bump > 1 && flat < bump / 3, `opart middle line bulges ${bump.toFixed(2)}, edge line flat ${flat.toFixed(2)}`);
}

// wireframe: cube top view, no creases/silhouette -> 12 edges (diagonals skipped) vs 18 with all
{
  const w = { ...opts, silhouette: false, creases: false, boundary: false, hidden: false, wireframe: true };
  const r1 = generateLines(pm, { dir: [0,0,-1], up: [0,1,0] }, { ...w, wireFlat: 1 });
  ok(r1.counts.wire === 12, `wireframe skips flat diagonals: ${r1.counts.wire} edges`);
  const r2 = generateLines(pm, { dir: [0,0,-1], up: [0,1,0] }, { ...w, wireFlat: 0 });
  ok(r2.counts.wire === 18, `wireframe all edges: ${r2.counts.wire}`);
  const r3 = generateLines(pm, { dir: [0,1,0], up: [0,0,1] }, { ...opts, silhouette: false, creases: false, contours: true, contourAxes: [0, 2], contourStep: 1 });
  ok(near(total(r3.polylines), 200, 1), `grid slices X+Z on front face: ${total(r3.polylines).toFixed(1)} ≈ 200`);
}

// layout + gcode
const prof = { ...PRESETS[0] };
const ls: LayoutSettings = { fitMode: 'fit', scale: 1, margin: 5, rotate: 0, mirror: false, offsetX: 0, offsetY: 0, simplify: 0.02, minLength: 0, joinTol: 0.2, optimize: true };
r = generateLines(pm, { dir: [0,0,-1], up: [0,1,0] }, opts);
const lay = layoutPaths(r.polylines, prof, ls);
ok(near(lay.bbox[3] - lay.bbox[1], 55, 0.01) && near((lay.bbox[0] + lay.bbox[2]) / 2, 79.5 / 2, 0.01), `fit: ${lay.bbox.map(v => v.toFixed(2))}`);
const g = generateGcode(lay.paths, prof, ls.joinTol, { source: 'cube.stl' });
ok(g.includes('G28') && g.includes('M3') && g.includes('M5') && /G1 X[\d.]+ Y[\d.]+ F3000/.test(g), 'gcode has pochitron style commands');
console.log(g.split('\n').slice(0, 22).join('\n'));
const st = computeStats(lay.paths, prof, 0.2);
ok(st.penLifts === 1 && near(st.drawLen, 220, 0.1), `stats lifts=${st.penLifts} draw=${st.drawLen.toFixed(1)}`);

// clipping
const cl = clipPolyline(Float64Array.from([-5,5, 5,5, 15,5, 15,15, 5,5]), 0, 0, 10, 10);
ok(cl.length === 2 && near(polyLength(cl[0]), 10, 1e-9), `clip pieces=${cl.length}`);

// printer.cfg import
const cfgPath = '/Users/ooe/src/ESP32Klipper/klipper.pochitron/printer.cfg';
if (existsSync(cfgPath)) {
  const p = profileFromPrinterCfg(readFileSync(cfgPath, 'utf8'), 'pochitron');
  ok(p.width === 79.5 && p.height === 65 && p.penDown === 'M3', `printer.cfg: ${JSON.stringify(p)}`);
}

// title text
if (existsSync('public/fonts/hershey.json') && existsSync('public/fonts/kanjivg.json')) {
  const latin = JSON.parse(readFileSync('public/fonts/hershey.json', 'utf8'));
  const kanji = JSON.parse(readFileSync('public/fonts/kanjivg.json', 'utf8'));
  const t = textPolylines('秋葉原ロボット部 AKB「テスト」１２', 5, latin, kanji);
  ok(t.missing.length === 0 && t.polylines.length > 40, `title text: ${t.polylines.length} strokes, width ${t.width.toFixed(1)} mm, missing [${t.missing}]`);
  let ymin = Infinity, ymax = -Infinity;
  for (const pl of t.polylines) for (let i = 1; i < pl.length; i += 2) { ymin = Math.min(ymin, pl[i]); ymax = Math.max(ymax, pl[i]); }
  ok(ymin >= -0.1 && ymax <= 5.1, `title inside line box: y ${ymin.toFixed(2)}..${ymax.toFixed(2)}`);
  const tb = textBlock('秋葉原\nAKBROBOT', 5, latin, kanji, 0, 'center', 1.4);
  ok(near(tb.height, 12, 1e-9) && tb.width > 20, `multi-line title: ${tb.width.toFixed(1)} x ${tb.height} mm`);
  ok(needsKanji('漢') && !needsKanji('ABC 「」'), 'needsKanji');
  const lay2 = layoutPaths(r.polylines, prof, { ...ls, title: { polylines: t.polylines, width: t.width, height: t.height, position: 'bottom', align: 'center', gap: 2 } });
  ok(lay2.titleScale < 1 && lay2.bbox[1] >= 5 - 1e-6 && lay2.bbox[1] < 6 && lay2.bbox[3] <= 60 + 1e-6, `title layout: scale ${lay2.titleScale.toFixed(3)} bbox ${lay2.bbox.map(v => v.toFixed(1))}`);
}

// perf: sphere-ish mesh 80k tris
const seg = 200, rings = 200, sp: number[] = [];
const pt = (i: number, j: number) => { const th = Math.PI * i / rings, ph = 2 * Math.PI * j / seg; return [Math.sin(th)*Math.cos(ph)*20, Math.sin(th)*Math.sin(ph)*20, Math.cos(th)*20]; };
for (let i = 0; i < rings; i++) for (let j = 0; j < seg; j++) { const a = pt(i,j), b = pt(i+1,j), c = pt(i+1,j+1), d = pt(i,j+1); sp.push(...a,...b,...c, ...a,...c,...d); }
let t0 = performance.now();
pm = prepareMesh(mesh(sp));
const t1 = performance.now();
r = generateLines(pm, { dir: [-1,1,-1], up: [0,0,1] }, { ...opts, resolution: 2048, contours: true, contourStep: 2 });
const t2 = performance.now();
ok(near(total(r.polylines.slice(0)), 0, 1e9), `sphere ${pm.triCount} tris: prepare ${(t1-t0).toFixed(0)}ms, lines ${(t2-t1).toFixed(0)}ms, ${r.polylines.length} polylines, silhouette ${r.counts.silhouette}`);

// ---- image input
{
  // 200x100: left half white, right half black
  const w = 200, h = 100, v = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) v[y * w + x] = x < 100 ? 1 : 0;
  const img: GrayImage = { w, h, v };
  const amp = (pl: Float64Array, x0: number, x1: number) => { let lo = Infinity, hi = -Infinity; for (let i = 0; i < pl.length; i += 2) if (pl[i] >= x0 && pl[i] <= x1) { lo = Math.min(lo, pl[i+1]); hi = Math.max(hi, pl[i+1]); } return hi - lo; };
  let q = imageToLines(img, { ...IMAGE_DEFAULTS, method: 'squiggle', lines: 10, blur: 0 });
  ok(q.polylines.length === 10, `squiggle: ${q.polylines.length} lines`);
  ok(amp(q.polylines[3], 10, 90) < 0.01 && amp(q.polylines[3], 110, 190) > 5, `squiggle flat on white ${amp(q.polylines[3], 10, 90).toFixed(2)}, wavy on black ${amp(q.polylines[3], 110, 190).toFixed(2)}`);
  q = imageToLines(img, { ...IMAGE_DEFAULTS, method: 'squiggle', lines: 10, blur: 0, skipWhite: true });
  ok(q.polylines.every((pl) => pl.every((x, i) => i % 2 || x >= 99)), `skip white: pen only on the black half`);
  q = imageToLines(img, { ...IMAGE_DEFAULTS, method: 'shift', lines: 10, blur: 0, amplitude: 0.5 });
  ok(q.polylines.length === 10 && amp(q.polylines[4], 10, 190) > 4, `shift lines step up on black: ${amp(q.polylines[4], 10, 190).toFixed(2)}`);
  q = imageToLines(img, { ...IMAGE_DEFAULTS, method: 'spiral', lines: 20, blur: 0 });
  ok(q.polylines.length >= 1 && q.polylines.every((pl) => pl.every((c, i) => c >= -6 && c <= (i % 2 ? h : w) + 6)), `spiral: ${q.polylines.length} pieces inside the picture`);
  q = imageToLines(img, { ...IMAGE_DEFAULTS, method: 'hatch', lines: 20, blur: 0, hatchLevels: 2, hatchAngle: 0 });
  ok(q.polylines.length > 0 && q.polylines.every((pl) => pl.every((x, i) => i % 2 || x >= 98)), `hatch only on dark half: ${q.polylines.length} strokes`);
  // grey 0.6 dark -> levels 1 (thr .33) and 2 (thr .67)? 0.6 < .67 -> only first layer
  const g: GrayImage = { w: 100, h: 100, v: new Float32Array(100 * 100).fill(0.4) };
  const h1 = imageToLines(g, { ...IMAGE_DEFAULTS, method: 'hatch', lines: 10, blur: 0, hatchLevels: 2, hatchAngle: 0 }).polylines.length;
  const h2 = imageToLines({ ...g, v: new Float32Array(100 * 100).fill(0) }, { ...IMAGE_DEFAULTS, method: 'hatch', lines: 10, blur: 0, hatchLevels: 2, hatchAngle: 0 }).polylines.length;
  ok(h1 > 0 && h2 > h1 * 1.6, `hatch layers: grey ${h1}, black ${h2}`);
  const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0]);
  const gi = rgbaToGray(rgba, 3, 1);
  ok(near(gi.v[0], 1, 1e-6) && near(gi.v[1], 0, 1e-6) && near(gi.v[2], 1, 1e-6), 'rgba to gray (transparent = white)');
}

// ---- image stage 2: tracing
{
  // white 100x100 with a black disc r=30 at the centre
  const w = 100, h = 100, v = new Float32Array(w * h).fill(1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.hypot(x + 0.5 - 50, y + 0.5 - 50) < 30) v[y * w + x] = 0;
  const disc: GrayImage = { w, h, v };
  let q = imageToLines(disc, { ...IMAGE_DEFAULTS, method: 'trace', blur: 0 });
  const L = q.polylines.reduce((a, p) => a + polyLength(p), 0);
  ok(q.polylines.length === 1 && near(L, 2 * Math.PI * 30, 3), `trace disc: ${q.polylines.length} loop, length ${L.toFixed(1)} ≈ ${(2*Math.PI*30).toFixed(1)}`);
  // a speck is dropped by minSize
  v[5 * w + 5] = 0;
  q = imageToLines(disc, { ...IMAGE_DEFAULTS, method: 'trace', blur: 0, minSize: 3 });
  ok(q.polylines.length === 1, `trace drops 1px speck (${q.polylines.length})`);
  q = imageToLines(disc, { ...IMAGE_DEFAULTS, method: 'trace', blur: 0, minSize: 0 });
  ok(q.polylines.length === 2, `trace keeps speck with minSize 0 (${q.polylines.length})`);
  v[5 * w + 5] = 1;
  // fill: hatch lines inside the disc only
  q = imageToLines(disc, { ...IMAGE_DEFAULTS, method: 'trace', blur: 0, outline: false, fill: 'hatch', lines: 20, hatchAngle: 0 });
  const inDisc = q.polylines.every((p) => { for (let i = 0; i < p.length; i += 2) if (Math.hypot(p[i] - 50, p[i+1] - 50) > 30.5) return false; return true; });
  ok(q.polylines.length > 5 && inDisc, `trace fill: ${q.polylines.length} hatch lines inside the disc`);
  const cross = imageToLines(disc, { ...IMAGE_DEFAULTS, method: 'trace', blur: 0, outline: false, fill: 'cross', lines: 20, hatchAngle: 0 }).polylines.length;
  ok(near(cross, q.polylines.length * 2, 2), `cross fill doubles: ${cross}`);
  // centre line of a thick stroke: a 6px-wide horizontal bar 20..80 -> one line ~60 long at y=50
  const b = new Float32Array(w * h).fill(1);
  for (let y = 47; y < 53; y++) for (let x = 20; x < 80; x++) b[y * w + x] = 0;
  q = imageToLines({ w, h, v: b }, { ...IMAGE_DEFAULTS, method: 'centerline', blur: 0, smooth: 0 });
  const cl = q.polylines.reduce((a, p) => a + polyLength(p), 0);
  const ys = q.polylines.flatMap((p) => Array.from(p).filter((_, i) => i % 2));
  ok(q.polylines.length === 1 && cl > 50 && cl < 62 && ys.every((y) => near(y, 50, 1.5)), `centerline bar: ${q.polylines.length} line, length ${cl.toFixed(1)}, y≈50`);
  // ring -> one closed loop
  const r = new Float32Array(w * h).fill(1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = Math.hypot(x + 0.5 - 50, y + 0.5 - 50); if (d > 25 && d < 31) r[y * w + x] = 0; }
  q = imageToLines({ w, h, v: r }, { ...IMAGE_DEFAULTS, method: 'centerline', blur: 0 });
  const rl = q.polylines.reduce((a, p) => a + polyLength(p), 0);
  ok(q.polylines.length === 1 && near(rl, 2 * Math.PI * 28, 8), `centerline ring: ${q.polylines.length} loop, length ${rl.toFixed(1)} ≈ ${(2*Math.PI*28).toFixed(1)}`);
}

// ---- stage 3: SVG paths, edges, stippling
{
  const L = (pls: number[][]) => pls.reduce((a, p) => a + polyLength(Float64Array.from(p)), 0);
  ok(near(L(parsePath('M0 0 L10 0 l0 10 H0 Z', 0.01)), 40, 1e-9), 'svg path M/L/l/H/Z square = 40');
  ok(near(L(parsePath('M0,0 C0,0 10,0 10,0', 0.01)), 10, 1e-6), 'svg straight cubic = 10');
  const circ = L(parsePath('M-10 0 A10 10 0 1 0 10 0 A10 10 0 1 0 -10 0Z', 0.001));
  ok(near(circ, 2 * Math.PI * 10, 0.05), `svg arcs circle ${circ.toFixed(3)} ≈ 62.832`);
  const packed = L(parsePath('M0 0a5 5 0 1010 0', 0.001));
  ok(near(packed, Math.PI * 5, 0.05), `svg packed arc flags ${packed.toFixed(3)} ≈ 15.708`);
  ok(parsePath('M0 0 10 0 M20 0 30 0', 0.1).length === 2, 'svg implicit lineto after M, two subpaths');
  const q = L(parsePath('M0 0 Q5 10 10 0 T20 0', 0.001));
  ok(q > 2 * 11 && q < 2 * 15, `svg Q/T length ${q.toFixed(2)}`);
  const m = parseTransform('translate(10 5) rotate(90) scale(2)');
  ok(near(m[0], 0, 1e-9) && near(m[1], 2, 1e-9) && near(m[4], 10, 1e-9) && near(m[5], 5, 1e-9), `svg transform ${m.map((v) => +v.toFixed(3))}`);

  // edges: black square on white -> outline ~ 4*40
  const w = 100, h = 100, v = new Float32Array(w * h).fill(1);
  for (let y = 30; y < 70; y++) for (let x = 30; x < 70; x++) v[y * w + x] = 0;
  const e = imageToLines({ w, h, v }, { ...IMAGE_DEFAULTS, method: 'edges', blur: 1, smooth: 0 });
  const el = e.polylines.reduce((a, p) => a + polyLength(p), 0);
  ok(e.polylines.length >= 1 && near(el, 160, 25), `edges square: ${e.polylines.length} lines, length ${el.toFixed(1)} ≈ 160`);
  const flat = imageToLines({ w, h, v: new Float32Array(w * h).fill(0.5) }, { ...IMAGE_DEFAULTS, method: 'edges' });
  ok(flat.polylines.length === 0, 'edges: flat grey has no edges');

  // stipple: left half black, right half white -> points only on the left; TSP is one line
  const s2 = new Float32Array(w * h).fill(1);
  for (let y = 0; y < h; y++) for (let x = 0; x < 50; x++) s2[y * w + x] = 0;
  const t0 = performance.now();
  const st = imageToLines({ w, h, v: s2 }, { ...IMAGE_DEFAULTS, method: 'stipple', points: 500, relax: 5 });
  const ms = performance.now() - t0;
  const pl = st.polylines[0];
  let maxx = 0;
  for (let i = 0; i < pl.length; i += 2) maxx = Math.max(maxx, pl[i]);
  ok(st.polylines.length === 1 && pl.length === 1000 && maxx <= 51, `stipple tsp: 1 line through 500 points, max x ${maxx.toFixed(1)} (${ms.toFixed(0)} ms)`);
  // TSP should be far shorter than a random order: ~ sqrt(N*A) ≈ sqrt(500*5000) = 1581
  const tl = polyLength(pl);
  ok(tl < 2400, `stipple tsp length ${tl.toFixed(0)} (random would be ~${(500 * 52).toFixed(0)})`);
  const dots = imageToLines({ w, h, v: s2 }, { ...IMAGE_DEFAULTS, method: 'stipple', points: 300, relax: 2, stippleMode: 'dots' });
  ok(dots.polylines.length === 300, `stipple dots: ${dots.polylines.length}`);
  // performance at full size
  const big = new Float32Array(600 * 450);
  for (let i = 0; i < big.length; i++) big[i] = ((i % 600) / 600);
  const t1 = performance.now();
  const sb = imageToLines({ w: 600, h: 450, v: big }, { ...IMAGE_DEFAULTS, method: 'stipple', points: 5000, relax: 8 });
  ok(sb.polylines[0].length === 10000, `stipple 600x450, 5000 points, 8 relax: ${(performance.now() - t1).toFixed(0)} ms`);
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
