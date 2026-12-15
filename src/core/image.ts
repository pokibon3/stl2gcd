// Raster image -> pen-plotter lines.
// Stage 1: squiggle waves, shifted lines, a spiral and tonal hatching.
// Stage 2: outline tracing (with hatched fill) and centre-line tracing of line art.
// Stage 3: edge detection (Canny) and stippling (weighted Voronoi) drawn as dots or one TSP line. Pure TypeScript (Worker, main thread, Node tests).
//
// Coordinates of the result: image pixels, x to the right, y UP (row 0 is the top
// of the picture, so y = height - row). The layout step scales them to the paper.

export interface GrayImage {
  w: number;
  h: number;
  /** brightness 0 (black) .. 1 (white), row-major from the top row */
  v: Float32Array;
}

import { chainSegments } from './lines.ts';

export type ImageMethod = 'squiggle' | 'shift' | 'spiral' | 'hatch' | 'trace' | 'centerline' | 'edges' | 'stipple';
export type FillMode = 'none' | 'hatch' | 'cross';

export interface ImageOptions {
  method: ImageMethod;
  lines: number; // number of lines (spiral: turns, hatch: lines across the height)
  amplitude: number; // squiggle/spiral: wave height in line spacings; shift: displacement in spacings
  frequency: number; // squiggle/spiral: waves per line spacing of length
  brightness: number; // -1..1 added to the brightness
  contrast: number; // -1..1
  gamma: number; // > 0, applied to the darkness
  invert: boolean;
  blur: number; // passes of a 3x3 box blur
  skipWhite: boolean; // squiggle/spiral/shift: lift the pen where the picture is (nearly) white
  whiteLevel: number; // 0..1 darkness below this counts as white
  hatchLevels: number; // 1..4 layers of hatching
  hatchAngle: number; // degrees, direction of the first layer
  // trace / centerline
  level: number; // 0..1: darker than this is "ink"
  smooth: number; // smoothing passes on the traced lines
  minSize: number; // px: drop blobs / strokes smaller than this
  outline: boolean; // trace: draw the outlines
  fill: FillMode; // trace: hatch the inside (lines = hatch lines across the height)
  // edges
  edgeHigh: number; // 0..1 of the strongest gradient: certain edges
  edgeLow: number; // 0..1: weaker edges kept when connected to certain ones
  // stipple
  points: number;
  relax: number; // Lloyd iterations
  stippleMode: 'tsp' | 'dots';
}

export const IMAGE_DEFAULTS: ImageOptions = {
  method: 'squiggle', lines: 70, amplitude: 0.9, frequency: 1, brightness: 0, contrast: 0, gamma: 1,
  invert: false, blur: 1, skipWhite: false, whiteLevel: 0.06, hatchLevels: 4, hatchAngle: 45,
  level: 0.5, smooth: 2, minSize: 3, outline: true, fill: 'none',
  edgeHigh: 0.3, edgeLow: 0.12, points: 3000, relax: 8, stippleMode: 'tsp',
};

export interface ImageResult {
  polylines: Float64Array[];
  counts: { silhouette: number; crease: number; boundary: number; wire: number; contour: number; segments: number };
  info?: string;
}

/** Brightness / contrast / gamma / invert / blur -> darkness map (0 = paper, 1 = full ink). */
export function darknessMap(img: GrayImage, o: ImageOptions): Float32Array {
  const { w, h, v } = img;
  let d = new Float32Array(w * h);
  const c = Math.max(-0.99, Math.min(0.99, o.contrast));
  const k = c >= 0 ? 1 / (1 - c) : 1 + c; // contrast slope around mid grey
  const g = Math.max(0.05, o.gamma);
  for (let i = 0; i < d.length; i++) {
    let b = v[i];
    if (o.invert) b = 1 - b;
    b = (b - 0.5) * k + 0.5 + o.brightness;
    b = b < 0 ? 0 : b > 1 ? 1 : b;
    d[i] = Math.pow(1 - b, g);
  }
  for (let p = 0; p < Math.max(0, Math.round(o.blur)); p++) {
    const nd = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            s += d[yy * w + xx];
            n++;
          }
        }
        nd[y * w + x] = s / n;
      }
    }
    d = nd;
  }
  return d;
}

/** Bilinear darkness at (x, y) in result coordinates (y up); 0 outside the picture. */
function sampler(img: GrayImage, d: Float32Array) {
  const { w, h } = img;
  return (x: number, y: number): number => {
    if (x < 0 || y < 0 || x > w || y > h) return 0;
    const fx = Math.min(w - 1, Math.max(0, x - 0.5));
    const fy = Math.min(h - 1, Math.max(0, h - y - 0.5));
    const i = Math.floor(fx), j = Math.floor(fy);
    const i1 = Math.min(w - 1, i + 1), j1 = Math.min(h - 1, j + 1);
    const tx = fx - i, ty = fy - j;
    return (d[j * w + i] * (1 - tx) + d[j * w + i1] * tx) * (1 - ty) + (d[j1 * w + i] * (1 - tx) + d[j1 * w + i1] * tx) * ty;
  };
}

/** Collects points into polylines, starting a new one whenever the pen must lift. */
class Pen {
  out: Float64Array[] = [];
  private cur: number[] = [];
  to(x: number, y: number) { this.cur.push(x, y); }
  lift() {
    if (this.cur.length >= 4) this.out.push(Float64Array.from(this.cur));
    this.cur = [];
  }
}

export function imageToLines(img: GrayImage, o: ImageOptions, onProgress?: (p: number, msg: string) => void): ImageResult {
  const counts = { silhouette: 0, crease: 0, boundary: 0, wire: 0, contour: 0, segments: 0 };
  if (!img.w || !img.h) return { polylines: [], counts };
  onProgress?.(0.1, '画像を下ごしらえ中');
  const d = darknessMap(img, o);
  const at = sampler(img, d);
  onProgress?.(0.4, '線を作成中');
  let r: { polylines: Float64Array[]; info?: string };
  switch (o.method) {
    case 'shift': r = shiftLines(img, at, o); break;
    case 'spiral': r = spiral(img, at, o); break;
    case 'hatch': r = hatch(img, at, o); break;
    case 'trace': r = trace(img, d, at, o); break;
    case 'centerline': r = centerline(img, d, o); break;
    case 'edges': r = edges(img, d, o); break;
    case 'stipple': r = stipple(img, d, o); break;
    default: r = squiggle(img, at, o);
  }
  counts.contour = r.polylines.length;
  onProgress?.(1, '完了');
  return { polylines: r.polylines, counts, info: r.info };
}

type At = (x: number, y: number) => number;

/** Horizontal lines wiggling with an amplitude that follows the darkness. */
function squiggle(img: GrayImage, at: At, o: ImageOptions) {
  const n = Math.max(1, Math.round(o.lines));
  const sp = img.h / n;
  const A = (Math.max(0, o.amplitude) * sp) / 2;
  const kf = (2 * Math.PI * Math.max(0.05, o.frequency)) / sp; // phase per unit length
  const dx = Math.min(sp / 4, (2 * Math.PI) / kf / 12);
  const nx = Math.ceil(img.w / dx);
  const pen = new Pen();
  for (let l = 0; l < n; l++) {
    const yc = img.h - (l + 0.5) * sp;
    const rev = l % 2 === 1; // serpentine
    for (let k = 0; k <= nx; k++) {
      const x = ((rev ? nx - k : k) / nx) * img.w;
      const dk = at(x, yc);
      if (o.skipWhite && dk < o.whiteLevel) { pen.lift(); continue; }
      pen.to(x, yc + A * dk * Math.sin(kf * x));
    }
    pen.lift();
  }
  return { polylines: pen.out };
}

/** Horizontal lines pushed up by the darkness (the op-art look); clamped so lines never touch. */
function shiftLines(img: GrayImage, at: At, o: ImageOptions) {
  const n = Math.max(1, Math.round(o.lines));
  const sp = img.h / n;
  const nx = Math.max(50, Math.ceil(img.w / Math.min(sp / 3, 1)));
  const rows: Float32Array[] = [];
  for (let l = 0; l < n; l++) {
    const yc = img.h - (l + 0.5) * sp;
    const row = new Float32Array(nx + 1);
    for (let k = 0; k <= nx; k++) row[k] = at((k / nx) * img.w, yc);
    rows.push(row);
  }
  // line l lies above line l+1 (l counts from the top): need amp*(d[l+1]-d[l]) < 0.9
  let dh = 0;
  for (let l = 0; l + 1 < n; l++) for (let k = 0; k <= nx; k++) dh = Math.max(dh, rows[l + 1][k] - rows[l][k]);
  const amp = Math.max(0, Math.min(o.amplitude, dh > 0 ? 0.9 / dh : Infinity));
  const pen = new Pen();
  for (let l = 0; l < n; l++) {
    const yc = img.h - (l + 0.5) * sp;
    const rev = l % 2 === 1;
    for (let i = 0; i <= nx; i++) {
      const k = rev ? nx - i : i;
      const dk = rows[l][k];
      if (o.skipWhite && dk < o.whiteLevel) { pen.lift(); continue; }
      pen.to((k / nx) * img.w, yc + amp * sp * dk);
    }
    pen.lift();
  }
  const info = amp < o.amplitude - 1e-9 ? `ずらし量を ${amp.toFixed(2)}（線間隔の倍）に抑えました（線が重ならないように）` : undefined;
  return { polylines: pen.out, info };
}

/** One Archimedean spiral from the centre, wiggling with the darkness. Cut at the picture edge. */
function spiral(img: GrayImage, at: At, o: ImageOptions) {
  const turns = Math.max(1, Math.round(o.lines));
  const cx = img.w / 2, cy = img.h / 2;
  const rMax = Math.hypot(img.w, img.h) / 2;
  const sp = rMax / turns; // distance between turns
  const A = (Math.max(0, o.amplitude) * sp) / 2;
  const kf = (2 * Math.PI * Math.max(0.05, o.frequency)) / sp;
  const ds = Math.min(sp / 4, (2 * Math.PI) / kf / 12); // arc step
  const pen = new Pen();
  let th = 0, s = 0;
  const thMax = 2 * Math.PI * turns;
  while (th <= thMax) {
    const r = (sp * th) / (2 * Math.PI);
    const ux = Math.cos(th), uy = Math.sin(th);
    const x0 = cx + r * ux, y0 = cy + r * uy;
    if (x0 < 0 || y0 < 0 || x0 > img.w || y0 > img.h) pen.lift();
    else {
      const dk = at(x0, y0);
      if (o.skipWhite && dk < o.whiteLevel) pen.lift();
      else {
        const rr = r + A * dk * Math.sin(kf * s);
        pen.to(cx + rr * ux, cy + rr * uy);
      }
    }
    // advance by about ds along the curve (near the centre limit the angle step)
    const dth = Math.min(0.3, ds / Math.max(r, sp / 4));
    th += dth;
    s += Math.max(r, sp / 4) * dth;
  }
  pen.lift();
  return { polylines: pen.out };
}

/** Tonal hatching: layer k (1..L) is drawn where the darkness exceeds k/(L+1). */
function hatch(img: GrayImage, at: At, o: ImageOptions) {
  const L = Math.max(1, Math.min(4, Math.round(o.hatchLevels)));
  const sp = img.h / Math.max(1, Math.round(o.lines));
  const offsets = [0, 90, 45, 135];
  const pen = new Pen();
  for (let k = 0; k < L; k++) hatchLayer(img, at, o.hatchAngle + offsets[k], (k + 1) / (L + 1), sp, sp * 0.6, pen);
  return { polylines: pen.out };
}

/** Parallel lines at `angleDeg`, `sp` apart, drawn where the darkness exceeds `thr`. */
function hatchLayer(img: GrayImage, at: At, angleDeg: number, thr: number, sp: number, minLen: number, pen: Pen) {
  const cx = img.w / 2, cy = img.h / 2;
  const R = Math.hypot(img.w, img.h) / 2;
  const step = Math.min(sp / 3, 0.5);
  {
    const th = (angleDeg * Math.PI) / 180;
    const ux = Math.cos(th), uy = Math.sin(th); // along the line
    const vx = -uy, vy = ux; // across
    const nl = Math.ceil(R / sp);
    let rev = false;
    for (let j = -nl; j <= nl; j++) {
      const ox = cx + vx * j * sp, oy = cy + vy * j * sp;
      const ns = Math.ceil((2 * R) / step);
      // runs of samples above the threshold, as [t0, t1] along the line
      const runs: [number, number][] = [];
      let start = NaN;
      for (let q = 0; q <= ns; q++) {
        const t = -R + q * step;
        const x = ox + ux * t, y = oy + uy * t;
        const on = x >= 0 && y >= 0 && x <= img.w && y <= img.h && at(x, y) > thr;
        if (on && Number.isNaN(start)) start = t;
        if (!on && !Number.isNaN(start)) { runs.push([start, t - step]); start = NaN; }
      }
      if (!Number.isNaN(start)) runs.push([start, R]);
      const keep = runs.filter(([a, b]) => b - a >= minLen);
      if (!keep.length) continue;
      if (rev) keep.reverse();
      for (const [a, b] of keep) {
        const [t0, t1] = rev ? [b, a] : [a, b];
        pen.to(ox + ux * t0, oy + uy * t0);
        pen.to(ox + ux * t1, oy + uy * t1);
        pen.lift();
      }
      rev = !rev;
    }
  }
}

// ------------------------------------------------------------------ stage 2: tracing

/** Outlines of the "ink" (darkness > level) by marching squares, smoothed; optional hatched fill. */
function trace(img: GrayImage, d: Float32Array, at: At, o: ImageOptions) {
  const pen = new Pen();
  if (o.outline) {
    for (const pl of isolines(img, d, o.level)) {
      const closed = pl.length >= 6 && Math.abs(pl[0] - pl[pl.length - 2]) < 1e-6 && Math.abs(pl[1] - pl[pl.length - 1]) < 1e-6;
      if (closed && Math.abs(polyArea(pl)) < o.minSize * o.minSize) continue;
      if (!closed && pathLen(pl) < o.minSize * 2) continue;
      pen.out.push(smoothPath(pl, o.smooth, closed));
    }
  }
  if (o.fill !== 'none') {
    const sp = img.h / Math.max(1, Math.round(o.lines));
    // keep the hatch a little inside the outline so it does not poke out
    const inside: At = (x, y) => at(x, y) - (o.outline ? 0.04 : 0);
    hatchLayer(img, inside, o.hatchAngle, o.level, sp, Math.max(sp * 0.5, o.minSize), pen);
    if (o.fill === 'cross') hatchLayer(img, inside, o.hatchAngle + 90, o.level, sp, Math.max(sp * 0.5, o.minSize), pen);
  }
  return { polylines: pen.out };
}

/** Marching squares on the darkness at pixel centres; the border counts as paper so loops close. */
function isolines(img: GrayImage, d: Float32Array, level: number): Float64Array[] {
  const { w, h } = img;
  const W = w + 2, H = h + 2; // padded grid
  const f = new Float32Array(W * H).fill(-level);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f[(y + 1) * W + x + 1] = d[y * w + x] - level;
  // grid point (i, j) sits at image x = i - 0.5, row j - 0.5  -> result y = h - (j - 0.5)
  const segs: number[] = [];
  const P = (i: number, j: number) => [i - 0.5, h - (j - 0.5)];
  // crossing on the edge between two grid points, computed the same way from both cells
  const cut = (i0: number, j0: number, i1: number, j1: number) => {
    if (i1 < i0 || (i1 === i0 && j1 < j0)) [i0, j0, i1, j1] = [i1, j1, i0, j0];
    const a = f[j0 * W + i0], b = f[j1 * W + i1];
    const t = a / (a - b);
    const p0 = P(i0, j0), p1 = P(i1, j1);
    return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
  };
  for (let j = 0; j + 1 < H; j++) {
    for (let i = 0; i + 1 < W; i++) {
      const a = f[j * W + i] > 0, b = f[j * W + i + 1] > 0, c = f[(j + 1) * W + i + 1] > 0, e = f[(j + 1) * W + i] > 0;
      const idx = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (e ? 8 : 0);
      if (idx === 0 || idx === 15) continue;
      const T = () => cut(i, j, i + 1, j), R = () => cut(i + 1, j, i + 1, j + 1);
      const B = () => cut(i, j + 1, i + 1, j + 1), L = () => cut(i, j, i, j + 1);
      const add = (p: number[], q: number[]) => segs.push(p[0], p[1], q[0], q[1]);
      switch (idx) {
        case 1: case 14: add(L(), T()); break;
        case 2: case 13: add(T(), R()); break;
        case 3: case 12: add(L(), R()); break;
        case 4: case 11: add(R(), B()); break;
        case 6: case 9: add(T(), B()); break;
        case 7: case 8: add(L(), B()); break;
        case 5: case 10: {
          // saddle: decide by the cell centre
          const mid = (f[j * W + i] + f[j * W + i + 1] + f[(j + 1) * W + i + 1] + f[(j + 1) * W + i]) / 4 > 0;
          if ((idx === 5) === mid) { add(L(), B()); add(T(), R()); } else { add(L(), T()); add(R(), B()); }
          break;
        }
      }
    }
  }
  return chainSegments(Float64Array.from(segs), 1e-6);
}

/** Centre lines of the ink: Zhang-Suen thinning, then walk the skeleton between junctions. */
function centerline(img: GrayImage, d: Float32Array, o: ImageOptions) {
  const { w, h } = img;
  const W = w + 2, H = h + 2;
  const g = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[y * w + x] > o.level) g[(y + 1) * W + x + 1] = 1;
  thin(g, W, H);
  return { polylines: traceSkeleton(g, W, H, h, o) };
}

/** Zhang-Suen thinning of a padded binary grid, in place. */
function thin(g: Uint8Array, W: number, H: number) {
  const del: number[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      del.length = 0;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const k = y * W + x;
          if (!g[k]) continue;
          const p2 = g[k - W], p3 = g[k - W + 1], p4 = g[k + 1], p5 = g[k + W + 1], p6 = g[k + W], p7 = g[k + W - 1], p8 = g[k - 1], p9 = g[k - W - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A = (+(!p2 && p3)) + (+(!p3 && p4)) + (+(!p4 && p5)) + (+(!p5 && p6)) + (+(!p6 && p7)) + (+(!p7 && p8)) + (+(!p8 && p9)) + (+(!p9 && p2));
          if (A !== 1) continue;
          if (pass === 0 ? p2 * p4 * p6 || p4 * p6 * p8 : p2 * p4 * p8 || p2 * p6 * p8) continue;
          del.push(k);
        }
      }
      for (const k of del) g[k] = 0;
      if (del.length) changed = true;
    }
  }
}

/** Walks a 1-pixel skeleton (padded grid) into polylines between ends and junctions. */
function traceSkeleton(g: Uint8Array, W: number, H: number, h: number, o: { minSize: number; smooth: number }): Float64Array[] {
  // neighbours: 4-connected ones, plus diagonals not already reachable through a 4-neighbour
  const nb = (k: number): number[] => {
    const out: number[] = [];
    const up = g[k - W], dn = g[k + W], lf = g[k - 1], rt = g[k + 1];
    if (up) out.push(k - W);
    if (dn) out.push(k + W);
    if (lf) out.push(k - 1);
    if (rt) out.push(k + 1);
    if (g[k - W - 1] && !up && !lf) out.push(k - W - 1);
    if (g[k - W + 1] && !up && !rt) out.push(k - W + 1);
    if (g[k + W - 1] && !dn && !lf) out.push(k + W - 1);
    if (g[k + W + 1] && !dn && !rt) out.push(k + W + 1);
    return out;
  };
  const used = new Set<number>();
  const ekey = (a: number, b: number) => (a < b ? a * W * H + b : b * W * H + a);
  const chains: { pts: number[]; ends: number }[] = [];
  const walk = (start: number, next: number) => {
    const pts = [start];
    let prev = start, cur = next;
    used.add(ekey(prev, cur));
    for (;;) {
      pts.push(cur);
      const n = nb(cur);
      if (n.length !== 2) break; // end or junction
      const nx = n[0] === prev ? n[1] : n[0];
      if (used.has(ekey(cur, nx))) break;
      used.add(ekey(cur, nx));
      prev = cur;
      cur = nx;
    }
    const endA = nb(start).length === 1 ? 1 : 0, endB = nb(cur).length === 1 ? 1 : 0;
    chains.push({ pts, ends: endA + endB });
  };
  const N = W * H;
  for (let k = 0; k < N; k++) {
    if (!g[k]) continue;
    const n = nb(k);
    if (n.length === 2) continue;
    for (const m of n) if (!used.has(ekey(k, m))) walk(k, m);
  }
  // pure loops (every pixel has 2 neighbours)
  for (let k = 0; k < N; k++) {
    if (!g[k]) continue;
    const n = nb(k);
    if (n.length === 2 && !used.has(ekey(k, n[0]))) walk(k, n[0]);
  }
  const pen = new Pen();
  for (const c of chains) {
    if (c.pts.length < 2) continue;
    const pl = new Float64Array(c.pts.length * 2);
    c.pts.forEach((k, i) => {
      pl[i * 2] = (k % W) - 0.5;
      pl[i * 2 + 1] = h - (Math.floor(k / W) - 0.5);
    });
    const len = pathLen(pl);
    // short spurs hanging off a stroke, and specks
    if (c.ends >= 1 && len < o.minSize * 2) continue;
    const closed = c.pts[0] === c.pts[c.pts.length - 1];
    pen.out.push(smoothPath(pl, o.smooth, closed));
  }
  return pen.out;
}

function polyArea(pl: Float64Array) {
  let a = 0;
  for (let i = 0; i + 3 < pl.length; i += 2) a += pl[i] * pl[i + 3] - pl[i + 2] * pl[i + 1];
  return a / 2;
}
function pathLen(pl: Float64Array) {
  let s = 0;
  for (let i = 0; i + 3 < pl.length; i += 2) s += Math.hypot(pl[i + 2] - pl[i], pl[i + 3] - pl[i + 1]);
  return s;
}
/** (1,2,1)/4 smoothing passes; open paths keep their ends, closed ones stay closed. */
function smoothPath(pl: Float64Array, passes: number, closed: boolean): Float64Array {
  const n = pl.length / 2;
  if (n < 3 || passes <= 0) return pl;
  let a = Float64Array.from(pl);
  for (let p = 0; p < Math.round(passes); p++) {
    const b = Float64Array.from(a);
    for (let i = 0; i < n; i++) {
      let im = i - 1, ip = i + 1;
      if (closed) {
        // the last point repeats the first
        if (i === 0 || i === n - 1) { im = n - 2; ip = 1; }
      } else if (i === 0 || i === n - 1) continue;
      b[i * 2] = (a[im * 2] + 2 * a[i * 2] + a[ip * 2]) / 4;
      b[i * 2 + 1] = (a[im * 2 + 1] + 2 * a[i * 2 + 1] + a[ip * 2 + 1]) / 4;
    }
    a = b;
  }
  return a;
}

/** RGBA pixels -> GrayImage (transparent = white paper), Rec.601 luma. */
export function rgbaToGray(rgba: Uint8ClampedArray, w: number, h: number): GrayImage {
  const v = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const y = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
    v[i] = y * a + (1 - a);
  }
  return { w, h, v };
}

// ------------------------------------------------------------------ stage 3: edges

/** Canny edges of the darkness map (Sobel, non-maximum suppression, hysteresis), traced into lines. */
function edges(img: GrayImage, d: Float32Array, o: ImageOptions) {
  const { w, h } = img;
  const mag = new Float32Array(w * h), dir = new Uint8Array(w * h);
  let max = 0;
  const at = (x: number, y: number) => d[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
      const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
      const m = Math.hypot(gx, gy);
      mag[y * w + x] = m;
      if (m > max) max = m;
      // 0: horizontal gradient (vertical edge), 1: 45deg, 2: vertical, 3: 135deg
      let a = (Math.atan2(gy, gx) * 180) / Math.PI;
      if (a < 0) a += 180;
      dir[y * w + x] = a < 22.5 || a >= 157.5 ? 0 : a < 67.5 ? 1 : a < 112.5 ? 2 : 3;
    }
  }
  if (max <= 0) return { polylines: [] };
  const hi = Math.max(1e-6, o.edgeHigh) * max, lo = Math.min(o.edgeLow, o.edgeHigh) * max;
  const W = w + 2, H = h + 2;
  const g = new Uint8Array(W * H); // 1 weak, 2 strong
  const OFF = [[1, 0], [1, 1], [0, 1], [-1, 1]];
  const stack: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const k = y * w + x, m = mag[k];
      if (m < lo) continue;
      const [ox, oy] = OFF[dir[k]];
      if (m < mag[k + oy * w + ox] || m < mag[k - oy * w - ox]) continue;
      const q = (y + 1) * W + x + 1;
      g[q] = m >= hi ? 2 : 1;
      if (g[q] === 2) stack.push(q);
    }
  }
  // hysteresis: weak pixels connected to strong ones become strong
  while (stack.length) {
    const q = stack.pop()!;
    for (const dq of [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1]) if (g[q + dq] === 1) { g[q + dq] = 2; stack.push(q + dq); }
  }
  for (let q = 0; q < g.length; q++) g[q] = g[q] === 2 ? 1 : 0;
  thin(g, W, H);
  return { polylines: traceSkeleton(g, W, H, h, o) };
}

// ------------------------------------------------------------------ stage 3: stippling

/** Small deterministic PRNG so the same settings give the same picture. */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Weighted Voronoi stippling (Secord): points follow the darkness; then dots or one TSP path. */
function stipple(img: GrayImage, d: Float32Array, o: ImageOptions) {
  const { w, h } = img;
  const N = Math.max(10, Math.min(50000, Math.round(o.points)));
  // density: ignore near-white so the paper stays clean
  const rho = new Float32Array(w * h);
  let total = 0;
  for (let k = 0; k < rho.length; k++) { const v = d[k] < o.whiteLevel ? 0 : d[k]; rho[k] = v; total += v; }
  if (total <= 0) return { polylines: [] };
  // initial points by inverse-CDF sampling
  const cdf = new Float64Array(rho.length);
  let acc = 0;
  for (let k = 0; k < rho.length; k++) { acc += rho[k]; cdf[k] = acc; }
  const rand = rng(12345);
  const px = new Float64Array(N), py = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    const r = rand() * acc;
    let lo = 0, hi = cdf.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < r) lo = m + 1; else hi = m; }
    px[n] = (lo % w) + rand();
    py[n] = Math.floor(lo / w) + rand();
  }
  // Lloyd relaxation with density-weighted centroids (row-major pixel coords, y down)
  const cell = Math.max(1, Math.sqrt((w * h) / N));
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const head = new Int32Array(gw * gh), next = new Int32Array(N);
  const build = () => {
    head.fill(-1);
    for (let n = 0; n < N; n++) {
      const c = Math.min(gh - 1, Math.max(0, Math.floor(py[n] / cell))) * gw + Math.min(gw - 1, Math.max(0, Math.floor(px[n] / cell)));
      next[n] = head[c];
      head[c] = n;
    }
  };
  const nearest = (x: number, y: number) => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
    let best = -1, bd = Infinity;
    for (let r = 0; r < Math.max(gw, gh); r++) {
      for (let j = cy - r; j <= cy + r; j++) {
        if (j < 0 || j >= gh) continue;
        for (let i = cx - r; i <= cx + r; i++) {
          if (i < 0 || i >= gw || (Math.abs(i - cx) !== r && Math.abs(j - cy) !== r)) continue;
          for (let n = head[j * gw + i]; n >= 0; n = next[n]) {
            const dd = (px[n] - x) ** 2 + (py[n] - y) ** 2;
            if (dd < bd) { bd = dd; best = n; }
          }
        }
      }
      if (best >= 0 && bd <= (r * cell) ** 2) break;
    }
    return best;
  };
  const sx = new Float64Array(N), sy = new Float64Array(N), sw = new Float64Array(N);
  for (let it = 0; it < Math.max(0, Math.round(o.relax)); it++) {
    build();
    sx.fill(0); sy.fill(0); sw.fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const r = rho[y * w + x];
        if (r <= 0) continue;
        const n = nearest(x + 0.5, y + 0.5);
        sx[n] += r * (x + 0.5); sy[n] += r * (y + 0.5); sw[n] += r;
      }
    }
    for (let n = 0; n < N; n++) if (sw[n] > 0) { px[n] = sx[n] / sw[n]; py[n] = sy[n] / sw[n]; }
  }
  // to result coordinates (y up)
  for (let n = 0; n < N; n++) py[n] = h - py[n];
  if (o.stippleMode === 'dots') {
    const r = Math.max(0.5, cell * 0.12);
    const out: Float64Array[] = [];
    for (let n = 0; n < N; n++) {
      const pl = new Float64Array(14);
      for (let k = 0; k <= 6; k++) { const a = (k / 6) * 2 * Math.PI; pl[k * 2] = px[n] + r * Math.cos(a); pl[k * 2 + 1] = py[n] + r * Math.sin(a); }
      out.push(pl);
    }
    return { polylines: out };
  }
  const order = tspOrder(px, py, cell);
  const pl = new Float64Array(N * 2);
  order.forEach((n, i) => { pl[i * 2] = px[n]; pl[i * 2 + 1] = py[n]; });
  return { polylines: [pl] };
}

/** Open TSP path: grid nearest neighbour, then windowed 2-opt within a time budget. */
function tspOrder(px: Float64Array, py: Float64Array, cell: number): Int32Array {
  const N = px.length;
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (let n = 0; n < N; n++) { minx = Math.min(minx, px[n]); maxx = Math.max(maxx, px[n]); miny = Math.min(miny, py[n]); maxy = Math.max(maxy, py[n]); }
  const gw = Math.max(1, Math.ceil((maxx - minx) / cell) + 1), gh = Math.max(1, Math.ceil((maxy - miny) / cell) + 1);
  const buckets: number[][] = Array.from({ length: gw * gh }, () => []);
  const cellOf = (n: number) => Math.floor((py[n] - miny) / cell) * gw + Math.floor((px[n] - minx) / cell);
  for (let n = 0; n < N; n++) buckets[cellOf(n)].push(n);
  const used = new Uint8Array(N);
  const order = new Int32Array(N);
  // start at the point nearest the lower-left corner
  let cur = 0;
  for (let n = 1; n < N; n++) if (px[n] + py[n] < px[cur] + py[cur]) cur = n;
  for (let k = 0; k < N; k++) {
    order[k] = cur;
    used[cur] = 1;
    const b = buckets[cellOf(cur)];
    b.splice(b.indexOf(cur), 1);
    if (k === N - 1) break;
    const cx = Math.floor((px[cur] - minx) / cell), cy = Math.floor((py[cur] - miny) / cell);
    let best = -1, bd = Infinity;
    for (let r = 0; r < Math.max(gw, gh); r++) {
      for (let j = cy - r; j <= cy + r; j++) {
        if (j < 0 || j >= gh) continue;
        for (let i = cx - r; i <= cx + r; i++) {
          if (i < 0 || i >= gw || (Math.abs(i - cx) !== r && Math.abs(j - cy) !== r)) continue;
          for (const n of buckets[j * gw + i]) {
            const dd = (px[n] - px[cur]) ** 2 + (py[n] - py[cur]) ** 2;
            if (dd < bd) { bd = dd; best = n; }
          }
        }
      }
      if (best >= 0 && bd <= (r * cell) ** 2) break;
    }
    cur = best;
  }
  // windowed 2-opt
  const dist = (a: number, b: number) => Math.hypot(px[order[a]] - px[order[b]], py[order[a]] - py[order[b]]);
  const t0 = performance.now();
  const K = 40;
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (let i = 0; i < N - 3; i++) {
      for (let j = i + 2; j < Math.min(N - 1, i + K); j++) {
        if (dist(i, i + 1) + dist(j, j + 1) > dist(i, j) + dist(i + 1, j + 1) + 1e-9) {
          for (let a = i + 1, b = j; a < b; a++, b--) { const t = order[a]; order[a] = order[b]; order[b] = t; }
          improved = true;
        }
      }
      if ((i & 1023) === 0 && performance.now() - t0 > 1500) return order;
    }
    if (!improved) break;
  }
  return order;
}
