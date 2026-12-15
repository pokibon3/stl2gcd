// 2D polylines -> plotter paths (layout, simplify, clip, order) -> G-code.

export interface Profile {
  id: string;
  name: string;
  width: number; // drawable X travel, mm
  height: number; // drawable Y travel, mm
  originX: number; // machine coordinate of the area's left edge
  originY: number; // machine coordinate of the area's bottom edge
  flipX: boolean; // machine X grows to the left of the paper
  flipY: boolean; // machine Y grows downwards on the paper
  drawSpeed: number; // mm/min
  travelSpeed: number; // mm/min
  accel: number; // mm/s^2, for the time estimate
  penUp: string;
  penDown: string;
  penDelay: number; // ms, G4 after pen moves (0 = none)
  home: boolean; // unused (kept for old saved profiles): homing goes in startGcode
  startGcode: string;
  endGcode: string;
  decimals: number;
  connection: 'moonraker' | 'serial' | 'none';
  host: string; // http://192.168.4.1
  baud: number;
}

export interface LayoutSettings {
  fitMode: 'fit' | 'scale';
  scale: number; // mm per model unit (scale mode)
  margin: number; // mm (fit mode)
  rotate: 0 | 90 | 180 | 270;
  mirror: boolean;
  offsetX: number; // mm, shifts the centred drawing
  offsetY: number;
  simplify: number; // mm
  minLength: number; // mm, shorter paths are dropped
  joinTol: number; // mm, travel shorter than this keeps the pen down
  optimize: boolean;
  title?: TitleBlock | null;
}

export interface TitleBlock {
  polylines: Float64Array[]; // mm, line box [0,width] x [0,height], y up
  width: number;
  height: number;
  position: 'top' | 'bottom';
  align: 'left' | 'center' | 'right';
  gap: number; // mm between title and drawing
}

export interface LayoutResult {
  paths: Float64Array[]; // paper coordinates (mm, area frame: origin = area corner)
  scale: number;
  bbox: [number, number, number, number];
  clipped: boolean;
  titleScale: number; // < 1 when the title was shrunk to fit the width
}

export interface PlotStats {
  paths: number;
  points: number;
  drawLen: number;
  travelLen: number;
  penLifts: number;
  seconds: number;
}

// ------------------------------------------------------------------ layout

export function layoutPaths(polys: Float64Array[], profile: Profile, s: LayoutSettings): LayoutResult {
  const rad = (s.rotate * Math.PI) / 180;
  const ca = Math.round(Math.cos(rad)), sa = Math.round(Math.sin(rad));
  const mx = s.mirror ? -1 : 1;
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const rot = polys.map((pl) => {
    const o = new Float64Array(pl.length);
    for (let i = 0; i < pl.length; i += 2) {
      const x = pl[i] * mx, y = pl[i + 1];
      const X = x * ca - y * sa, Y = x * sa + y * ca;
      o[i] = X; o[i + 1] = Y;
      if (X < bx0) bx0 = X;
      if (X > bx1) bx1 = X;
      if (Y < by0) by0 = Y;
      if (Y > by1) by1 = Y;
    }
    return o;
  });
  // title band
  const t = s.title && s.title.polylines.length ? s.title : null;
  let titlePaths: Float64Array[] = [];
  let titleScale = 1, band = 0, regionY0 = 0, regionY1 = profile.height;
  if (t) {
    const avail = Math.max(1e-6, profile.width - 2 * s.margin);
    titleScale = Math.min(1, avail / Math.max(1e-9, t.width));
    const tw = t.width * titleScale, th = t.height * titleScale;
    band = th + t.gap;
    const x0 = t.align === 'left' ? s.margin : t.align === 'right' ? profile.width - s.margin - tw : (profile.width - tw) / 2;
    const y0 = t.position === 'top' ? profile.height - s.margin - th : s.margin;
    titlePaths = t.polylines.map((pl) => {
      const o = new Float64Array(pl.length);
      for (let i = 0; i < pl.length; i += 2) { o[i] = x0 + pl[i] * titleScale; o[i + 1] = y0 + pl[i + 1] * titleScale; }
      return o;
    });
    if (t.position === 'top') regionY1 = profile.height - band;
    else regionY0 = band;
  }
  const bw = bx1 - bx0 || 1e-9, bh = by1 - by0 || 1e-9;
  let scale: number;
  if (s.fitMode === 'fit') {
    const aw = Math.max(1e-6, profile.width - 2 * s.margin);
    const ah = Math.max(1e-6, regionY1 - regionY0 - 2 * s.margin);
    scale = Math.min(aw / bw, ah / bh);
  } else {
    scale = s.scale;
  }
  if (!rot.length) { scale = 1; bx0 = bx1 = by0 = by1 = 0; }
  const cxm = (bx0 + bx1) / 2, cym = (by0 + by1) / 2;
  const tx = profile.width / 2 + s.offsetX, ty = (regionY0 + regionY1) / 2 + s.offsetY;
  let paths = rot.map((pl) => {
    for (let i = 0; i < pl.length; i += 2) {
      pl[i] = (pl[i] - cxm) * scale + tx;
      pl[i + 1] = (pl[i + 1] - cym) * scale + ty;
    }
    return s.simplify > 0 ? simplify(pl, s.simplify) : pl;
  });
  paths = paths.concat(titlePaths.map((pl) => (s.simplify > 0 ? simplify(pl, Math.min(s.simplify, 0.02)) : pl)));
  // clip to the plotter area
  let clipped = false;
  const eps = 1e-6;
  const out: Float64Array[] = [];
  for (const pl of paths) {
    let inside = true;
    for (let i = 0; i < pl.length; i += 2) {
      if (pl[i] < -eps || pl[i] > profile.width + eps || pl[i + 1] < -eps || pl[i + 1] > profile.height + eps) { inside = false; break; }
    }
    if (inside) out.push(pl);
    else {
      clipped = true;
      for (const c of clipPolyline(pl, 0, 0, profile.width, profile.height)) out.push(c);
    }
  }
  paths = out.filter((pl) => s.minLength <= 0 || polyLength(pl) >= s.minLength);
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const pl of paths) {
    for (let i = 0; i < pl.length; i += 2) {
      bbox[0] = Math.min(bbox[0], pl[i]);
      bbox[1] = Math.min(bbox[1], pl[i + 1]);
      bbox[2] = Math.max(bbox[2], pl[i]);
      bbox[3] = Math.max(bbox[3], pl[i + 1]);
    }
  }
  if (s.optimize) paths = orderPaths(paths, 0, 0);
  if (!paths.length) return { paths, scale, bbox: [0, 0, 0, 0], clipped, titleScale };
  return { paths, scale, bbox, clipped, titleScale };
}

export function polyLength(pl: Float64Array): number {
  let L = 0;
  for (let i = 2; i < pl.length; i += 2) L += Math.hypot(pl[i] - pl[i - 2], pl[i + 1] - pl[i - 1]);
  return L;
}

/** Ramer-Douglas-Peucker, iterative. Closed loops keep their end point. */
export function simplify(pl: Float64Array, tol: number): Float64Array {
  const n = pl.length / 2;
  if (n <= 2) return pl;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: number[] = [0, n - 1];
  const tol2 = tol * tol;
  while (stack.length) {
    const b = stack.pop()!, a = stack.pop()!;
    const ax = pl[a * 2], ay = pl[a * 2 + 1], bx = pl[b * 2], by = pl[b * 2 + 1];
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pl[i * 2] - ax, py = pl[i * 2 + 1] - ay;
      let d2: number;
      if (L2 < 1e-24) d2 = px * px + py * py;
      else {
        const c = px * dy - py * dx;
        d2 = (c * c) / L2;
      }
      if (d2 > best) { best = d2; bi = i; }
    }
    if (bi >= 0 && best > tol2) {
      keep[bi] = 1;
      stack.push(a, bi, bi, b);
    }
  }
  const o: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) o.push(pl[i * 2], pl[i * 2 + 1]);
  return Float64Array.from(o);
}

/** Liang-Barsky clip of a polyline to a rectangle; returns inside pieces. */
export function clipPolyline(pl: Float64Array, x0: number, y0: number, x1: number, y1: number): Float64Array[] {
  const res: Float64Array[] = [];
  let cur: number[] = [];
  const flush = () => {
    if (cur.length >= 4) res.push(Float64Array.from(cur));
    cur = [];
  };
  for (let i = 2; i < pl.length; i += 2) {
    const ax = pl[i - 2], ay = pl[i - 1], bx = pl[i], by = pl[i + 1];
    const dx = bx - ax, dy = by - ay;
    let t0 = 0, t1 = 1;
    const p = [-dx, dx, -dy, dy];
    const q = [ax - x0, x1 - ax, ay - y0, y1 - ay];
    let ok = true;
    for (let k = 0; k < 4; k++) {
      if (Math.abs(p[k]) < 1e-15) {
        if (q[k] < 0) { ok = false; break; }
      } else {
        const t = q[k] / p[k];
        if (p[k] < 0) { if (t > t1) { ok = false; break; } if (t > t0) t0 = t; }
        else { if (t < t0) { ok = false; break; } if (t < t1) t1 = t; }
      }
    }
    if (!ok) { flush(); continue; }
    const sx = ax + dx * t0, sy = ay + dy * t0, ex = ax + dx * t1, ey = ay + dy * t1;
    if (t0 > 0 || cur.length === 0) {
      flush();
      cur.push(sx, sy);
    }
    cur.push(ex, ey);
    if (t1 < 1) flush();
  }
  flush();
  return res;
}

/** Greedy nearest-neighbour ordering; paths may be reversed. Grid accelerated. */
export function orderPaths(paths: Float64Array[], sx: number, sy: number): Float64Array[] {
  const n = paths.length;
  if (n <= 1) return paths;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const ex = new Float64Array(n * 2), ey = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    const pl = paths[i];
    ex[i * 2] = pl[0]; ey[i * 2] = pl[1];
    ex[i * 2 + 1] = pl[pl.length - 2]; ey[i * 2 + 1] = pl[pl.length - 1];
    for (let k = 0; k < 2; k++) {
      x0 = Math.min(x0, ex[i * 2 + k]); x1 = Math.max(x1, ex[i * 2 + k]);
      y0 = Math.min(y0, ey[i * 2 + k]); y1 = Math.max(y1, ey[i * 2 + k]);
    }
  }
  const dim = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(n))));
  const cw = Math.max((x1 - x0) / dim, (y1 - y0) / dim, 1e-9);
  const gw = Math.floor((x1 - x0) / cw) + 1, gh = Math.floor((y1 - y0) / cw) + 1;
  const cells: number[][] = new Array(gw * gh);
  const cellOf = (x: number, y: number): [number, number] => [
    Math.min(gw - 1, Math.max(0, Math.floor((x - x0) / cw))),
    Math.min(gh - 1, Math.max(0, Math.floor((y - y0) / cw))),
  ];
  for (let e = 0; e < n * 2; e++) {
    const [ci, cj] = cellOf(ex[e], ey[e]);
    (cells[cj * gw + ci] ??= []).push(e);
  }
  const used = new Uint8Array(n);
  const order: Float64Array[] = [];
  let px = sx, py = sy;
  for (let step = 0; step < n; step++) {
    const [ci, cj] = cellOf(px, py);
    let best = -1, bestD = Infinity;
    const maxR = Math.max(gw, gh);
    for (let r = 0; r <= maxR; r++) {
      // distance from the point to the ring r is at least (r-1)*cw
      if (best >= 0 && (r - 1) * cw > Math.sqrt(bestD)) break;
      for (let j = cj - r; j <= cj + r; j++) {
        if (j < 0 || j >= gh) continue;
        const edge = j === cj - r || j === cj + r;
        for (let i = ci - r; i <= ci + r; i += edge ? 1 : 2 * r || 1) {
          if (i < 0 || i >= gw) continue;
          const list = cells[j * gw + i];
          if (!list) continue;
          let w = 0;
          for (let q = 0; q < list.length; q++) {
            const e = list[q];
            if (used[e >> 1]) continue;
            list[w++] = e;
            const d = (ex[e] - px) ** 2 + (ey[e] - py) ** 2;
            if (d < bestD) { bestD = d; best = e; }
          }
          list.length = w;
        }
      }
    }
    if (best < 0) break;
    const pi = best >> 1;
    used[pi] = 1;
    let pl = paths[pi];
    if (best & 1) pl = reversePath(pl);
    order.push(pl);
    px = pl[pl.length - 2]; py = pl[pl.length - 1];
  }
  return order;
}

function reversePath(pl: Float64Array): Float64Array {
  const o = new Float64Array(pl.length);
  const n = pl.length / 2;
  for (let i = 0; i < n; i++) {
    o[i * 2] = pl[(n - 1 - i) * 2];
    o[i * 2 + 1] = pl[(n - 1 - i) * 2 + 1];
  }
  return o;
}

// ------------------------------------------------------------------ G-code

export function toMachine(profile: Profile, x: number, y: number): [number, number] {
  const mx = profile.flipX ? profile.width - x : x;
  const my = profile.flipY ? profile.height - y : y;
  return [mx + profile.originX, my + profile.originY];
}

export function computeStats(paths: Float64Array[], profile: Profile, joinTol: number): PlotStats {
  let drawLen = 0, travelLen = 0, lifts = 0, points = 0, sec = 0;
  const vd = profile.drawSpeed / 60, vt = profile.travelSpeed / 60;
  const a = Math.max(1, profile.accel);
  let px = 0, py = 0;
  let down = false;
  for (const pl of paths) {
    const d = Math.hypot(pl[0] - px, pl[1] - py);
    if (!down || d > joinTol) {
      if (down) lifts++;
      travelLen += d;
      sec += moveTime(d, vt, a);
      sec += (profile.penDelay / 1000) * 2 + 0.05;
    } else {
      drawLen += d;
      sec += d / vd;
    }
    down = true;
    const L = polyLength(pl);
    drawLen += L;
    sec += L / vd + vd / a;
    points += pl.length / 2;
    px = pl[pl.length - 2]; py = pl[pl.length - 1];
  }
  if (down) lifts++;
  return { paths: paths.length, points, drawLen, travelLen, penLifts: lifts, seconds: sec };
}

function moveTime(d: number, v: number, a: number): number {
  const dAcc = (v * v) / a;
  if (d >= dAcc) return d / v + v / a;
  return 2 * Math.sqrt(d / a);
}

export function formatTime(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** Lines kept as written (comments too), blank lines dropped. */
function rawLines(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length);
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length);
}

export function generateGcode(
  paths: Float64Array[],
  profile: Profile,
  joinTol: number,
  meta: { source: string; comments?: string[] },
): string {
  const dec = Math.max(0, Math.min(5, profile.decimals));
  const f = (v: number) => {
    const s = v.toFixed(dec);
    return s === '-0' || /^-0\.0*$/.test(s) ? (0).toFixed(dec) : s;
  };
  const st = computeStats(paths, profile, joinTol);
  const out: string[] = [];
  let mx0 = Infinity, my0 = Infinity, mx1 = -Infinity, my1 = -Infinity;
  for (const pl of paths) {
    for (let i = 0; i < pl.length; i += 2) {
      const [x, y] = toMachine(profile, pl[i], pl[i + 1]);
      mx0 = Math.min(mx0, x); mx1 = Math.max(mx1, x);
      my0 = Math.min(my0, y); my1 = Math.max(my1, y);
    }
  }
  out.push(`; stl2gcd pen plotter G-code`);
  out.push(`; source: ${meta.source}`);
  for (const c of meta.comments ?? []) out.push(`; ${c}`);
  out.push(`; plotter: ${profile.name} (${profile.width} x ${profile.height} mm)`);
  if (paths.length) out.push(`; X ${f(mx0)}..${f(mx1)} Y ${f(my0)}..${f(my1)}`);
  out.push(`; paths ${st.paths}, draw ${st.drawLen.toFixed(0)} mm, travel ${st.travelLen.toFixed(0)} mm, pen lifts ${st.penLifts}, est. ${formatTime(st.seconds)}`);
  out.push(`; feed: draw F${profile.drawSpeed}, travel F${profile.travelSpeed}`);
  out.push('');
  // the start G-code is the whole header (homing, G90/G21, pen up ...)
  out.push(...rawLines(profile.startGcode));
  out.push('');
  const dwell = profile.penDelay > 0 ? [`G4 P${Math.round(profile.penDelay)}`] : [];
  let down = false;
  let px = NaN, py = NaN;
  for (const pl of paths) {
    const [sx, sy] = toMachine(profile, pl[0], pl[1]);
    const d = Math.hypot(pl[0] - px, pl[1] - py);
    let needF = false;
    if (down && d <= joinTol) {
      if (d > 0) out.push(`G1 X${f(sx)} Y${f(sy)}`);
    } else {
      if (down) {
        out.push(...lines(profile.penUp), ...dwell);
      }
      out.push(`G0 X${f(sx)} Y${f(sy)} F${profile.travelSpeed}`);
      out.push(...lines(profile.penDown), ...dwell);
      down = true;
      needF = true;
    }
    for (let i = 2; i < pl.length; i += 2) {
      const [x, y] = toMachine(profile, pl[i], pl[i + 1]);
      out.push(`G1 X${f(x)} Y${f(y)}${needF ? ` F${profile.drawSpeed}` : ''}`);
      needF = false;
    }
    px = pl[pl.length - 2]; py = pl[pl.length - 1];
  }
  // nothing is added here: the end G-code (as shown in the settings) lifts the pen
  out.push('');
  out.push(...rawLines(profile.endGcode));
  out.push('');
  return out.join('\n');
}
