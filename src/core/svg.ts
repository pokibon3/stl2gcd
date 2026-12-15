// SVG -> polylines in millimetres (y up), for drawing vector artwork directly.
// The path and transform parsers are pure; svgToPolylines walks a DOM Document
// (DOMParser in the browser).

export type Mat = [number, number, number, number, number, number]; // a b c d e f  (x' = a x + c y + e)

const I: Mat = [1, 0, 0, 1, 0, 0];
export function mul(m: Mat, n: Mat): Mat {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

/** transform="translate(..) rotate(..) scale(..) matrix(..) skewX(..) skewY(..)" */
export function parseTransform(s: string | null | undefined): Mat {
  let m: Mat = I;
  if (!s) return m;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let t: RegExpExecArray | null;
  while ((t = re.exec(s))) {
    const a = (t[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
    let n: Mat = I;
    switch (t[1]) {
      case 'matrix': if (a.length === 6) n = a as Mat; break;
      case 'translate': n = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0]; break;
      case 'scale': n = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0]; break;
      case 'rotate': {
        const r = ((a[0] ?? 0) * Math.PI) / 180, c = Math.cos(r), s2 = Math.sin(r);
        n = [c, s2, -s2, c, 0, 0];
        if (a.length >= 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
        break;
      }
      case 'skewX': n = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0]; break;
      case 'skewY': n = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0]; break;
    }
    m = mul(m, n);
  }
  return m;
}

/**
 * Path data -> polylines (user units, y down). `tol` is the allowed chord error
 * for curves, in the same units.
 */
export function parsePath(d: string, tol: number): number[][] {
  const toks = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const out: number[][] = [];
  let cur: number[] = [];
  let i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0;
  let lcx = 0, lcy = 0, lqx = 0, lqy = 0, prev = '';
  const isNum = () => i < toks.length && !/^[a-zA-Z]$/.test(toks[i]);
  const num = () => Number(toks[i++]);
  const flag = () => {
    // arc flags may be written without separators ("a10 10 0 0110 10")
    const t = toks[i];
    if (t.length > 1 && (t[0] === '0' || t[0] === '1')) { toks[i] = t.slice(1); return Number(t[0]); }
    i++;
    return Number(t);
  };
  const end = () => { if (cur.length >= 4) out.push(cur); cur = []; };
  const line = (nx: number, ny: number) => { if (!cur.length) cur.push(x, y); cur.push(nx, ny); x = nx; y = ny; };
  const tolSteps = (len: number) => Math.max(2, Math.min(256, Math.ceil(Math.sqrt(len / Math.max(1e-9, tol)) * 1.2)));
  const cubic = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => {
    const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
    const n = tolSteps(len);
    const x0 = x, y0 = y;
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      line(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
    }
    lcx = x2; lcy = y2;
  };
  const quad = (x1: number, y1: number, x2: number, y2: number) => {
    const n = tolSteps(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1));
    const x0 = x, y0 = y;
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      line(u * u * x0 + 2 * u * t * x1 + t * t * x2, u * u * y0 + 2 * u * t * y1 + t * t * y2);
    }
    lqx = x1; lqy = y1;
  };
  const arc = (rx: number, ry: number, phi: number, large: number, sweep: number, x2: number, y2: number) => {
    // SVG endpoint -> centre parameterisation (SVG 1.1, F.6.5)
    const x1 = x, y1 = y;
    if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) { line(x2, y2); return; }
    rx = Math.abs(rx); ry = Math.abs(ry);
    const p = (phi * Math.PI) / 180, cp = Math.cos(p), sp = Math.sin(p);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    const xp = cp * dx + sp * dy, yp = -sp * dx + cp * dy;
    const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
    if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    const num2 = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
    const den = rx * rx * yp * yp + ry * ry * xp * xp;
    let co = Math.sqrt(Math.max(0, num2 / den));
    if (large === sweep) co = -co;
    const cxp = (co * rx * yp) / ry, cyp = (-co * ry * xp) / rx;
    const cx = cp * cxp - sp * cyp + (x1 + x2) / 2, cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
    const ang = (ux: number, uy: number, vx: number, vy: number) => {
      const a = Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy)))));
      return ux * vy - uy * vx < 0 ? -a : a;
    };
    const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
    let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI;
    if (sweep && dt < 0) dt += 2 * Math.PI;
    const n = tolSteps(Math.abs(dt) * Math.max(rx, ry) * 2);
    for (let k = 1; k <= n; k++) {
      const t = t1 + (dt * k) / n;
      const ex = rx * Math.cos(t), ey = ry * Math.sin(t);
      line(k === n ? x2 : cx + cp * ex - sp * ey, k === n ? y2 : cy + sp * ex + cp * ey);
    }
  };
  while (i < toks.length) {
    if (!isNum()) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': end(); x = num() + ox; y = num() + oy; sx = x; sy = y; cmd = rel ? 'l' : 'L'; break;
      case 'L': line(num() + ox, num() + oy); break;
      case 'H': line(num() + ox, y); break;
      case 'V': line(x, num() + oy); break;
      case 'C': { const a = num() + ox, b = num() + oy, c = num() + ox, e = num() + oy; cubic(a, b, c, e, num() + ox, num() + oy); break; }
      case 'S': {
        const r1x = /[CS]/i.test(prev) ? 2 * x - lcx : x, r1y = /[CS]/i.test(prev) ? 2 * y - lcy : y;
        const c = num() + ox, e = num() + oy;
        cubic(r1x, r1y, c, e, num() + ox, num() + oy);
        break;
      }
      case 'Q': { const a = num() + ox, b = num() + oy; quad(a, b, num() + ox, num() + oy); break; }
      case 'T': {
        const r1x = /[QT]/i.test(prev) ? 2 * x - lqx : x, r1y = /[QT]/i.test(prev) ? 2 * y - lqy : y;
        quad(r1x, r1y, num() + ox, num() + oy);
        break;
      }
      case 'A': {
        const rx = num(), ry = num(), phi = num(), la = flag(), sw = flag();
        arc(rx, ry, phi, la, sw, num() + ox, num() + oy);
        break;
      }
      case 'Z': if (cur.length) { line(sx, sy); } end(); x = sx; y = sy; break;
      default: i++; // unknown token
    }
    prev = cmd;
  }
  end();
  return out;
}

const UNIT: Record<string, number> = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, '': 25.4 / 96 };
function lengthMm(s: string | null): number | null {
  if (!s) return null;
  const m = s.trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(mm|cm|in|pt|pc|px)?$/i);
  return m ? Number(m[1]) * (UNIT[(m[2] ?? '').toLowerCase()] ?? 1) : null;
}

export interface SvgResult {
  polylines: Float64Array[];
  width: number; // mm
  height: number; // mm
  shapes: number;
}

/** Walks the SVG and returns every visible shape outline in millimetres, y up. */
export function svgToPolylines(doc: Document, tolMm: number): SvgResult {
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg') throw new Error('SVG ではありません');
  const vb = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0;
  let wMm = lengthMm(root.getAttribute('width')), hMm = lengthMm(root.getAttribute('height'));
  if (root.getAttribute('width')?.trim().endsWith('%')) wMm = null;
  if (root.getAttribute('height')?.trim().endsWith('%')) hMm = null;
  // user unit -> mm
  let k = 25.4 / 96;
  if (hasVb && wMm) k = wMm / vb[2];
  else if (hasVb && hMm) k = hMm / vb[3];
  const ox = hasVb ? vb[0] : 0, oy = hasVb ? vb[1] : 0;
  const tol = tolMm / k;
  const polys: Float64Array[] = [];
  let shapes = 0;
  const hidden = (el: Element) => {
    const st = (el.getAttribute('style') ?? '').replace(/\s/g, '');
    return el.getAttribute('display') === 'none' || el.getAttribute('visibility') === 'hidden' || /display:none|visibility:hidden/.test(st);
  };
  const emit = (lines: number[][], m: Mat) => {
    for (const l of lines) {
      const pl = new Float64Array(l.length);
      for (let j = 0; j < l.length; j += 2) {
        const X = m[0] * l[j] + m[2] * l[j + 1] + m[4], Y = m[1] * l[j] + m[3] * l[j + 1] + m[5];
        pl[j] = (X - ox) * k;
        pl[j + 1] = -(Y - oy) * k; // y up
      }
      polys.push(pl);
    }
    if (lines.length) shapes++;
  };
  const n = (el: Element, a: string) => Number(el.getAttribute(a) ?? 0) || 0;
  const ids = new Map<string, Element>();
  root.querySelectorAll('[id]').forEach((e) => ids.set(e.getAttribute('id')!, e));
  const walk = (el: Element, m: Mat, depth: number) => {
    if (depth > 50 || hidden(el)) return;
    const tag = el.localName.toLowerCase();
    if (['defs', 'clippath', 'mask', 'symbol', 'marker', 'pattern', 'style', 'script', 'metadata', 'title', 'desc', 'lineargradient', 'radialgradient', 'filter'].includes(tag) && depth > 0) return;
    const mm = mul(m, parseTransform(el.getAttribute('transform')));
    const sc = (r: number) => r; // radii are in local units (the matrix applies)
    switch (tag) {
      case 'path': emit(parsePath(el.getAttribute('d') ?? '', tol / scaleOf(mm)), mm); break;
      case 'line': emit([[n(el, 'x1'), n(el, 'y1'), n(el, 'x2'), n(el, 'y2')]], mm); break;
      case 'polyline':
      case 'polygon': {
        const p = (el.getAttribute('points')?.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
        if (p.length >= 4) { if (tag === 'polygon') p.push(p[0], p[1]); emit([p.slice(0, p.length - (p.length % 2))], mm); }
        break;
      }
      case 'rect': {
        const x = n(el, 'x'), y = n(el, 'y'), w = n(el, 'width'), h = n(el, 'height');
        let rx = n(el, 'rx'), ry = n(el, 'ry');
        if (w <= 0 || h <= 0) break;
        if (rx && !ry) ry = rx;
        if (ry && !rx) rx = ry;
        rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
        const d = rx > 0
          ? `M${x + rx},${y}H${x + w - rx}A${rx},${ry} 0 0 1 ${x + w},${y + ry}V${y + h - ry}A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}H${x + rx}A${rx},${ry} 0 0 1 ${x},${y + h - ry}V${y + ry}A${rx},${ry} 0 0 1 ${x + rx},${y}Z`
          : `M${x},${y}H${x + w}V${y + h}H${x}Z`;
        emit(parsePath(d, tol / scaleOf(mm)), mm);
        break;
      }
      case 'circle':
      case 'ellipse': {
        const cx = n(el, 'cx'), cy = n(el, 'cy');
        const rx = sc(tag === 'circle' ? n(el, 'r') : n(el, 'rx')), ry = sc(tag === 'circle' ? n(el, 'r') : n(el, 'ry'));
        if (rx <= 0 || ry <= 0) break;
        emit(parsePath(`M${cx - rx},${cy}A${rx},${ry} 0 1 0 ${cx + rx},${cy}A${rx},${ry} 0 1 0 ${cx - rx},${cy}Z`, tol / scaleOf(mm)), mm);
        break;
      }
      case 'use': {
        const href = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '';
        const ref = href.startsWith('#') ? ids.get(href.slice(1)) : undefined;
        if (ref) {
          const t = mul(mm, [1, 0, 0, 1, n(el, 'x'), n(el, 'y')]);
          if (ref.localName === 'symbol') for (const c of Array.from(ref.children)) walk(c, t, depth + 1);
          else walk(ref, t, depth + 1);
        }
        break;
      }
      default:
        for (const c of Array.from(el.children)) walk(c, mm, depth + 1);
    }
  };
  walk(root, I, 0);
  const width = hasVb ? vb[2] * k : (wMm ?? 0), height = hasVb ? vb[3] * k : (hMm ?? 0);
  return { polylines: polys, width, height, shapes };
}

function scaleOf(m: Mat) {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
}
