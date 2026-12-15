// 3D mesh -> 2D line drawing (silhouettes, creases, boundaries, slice contours)
// with hidden-line removal by a software depth buffer.
// Pure TypeScript: runs in a Web Worker and in Node (tests).

export type Vec3 = [number, number, number];

export interface MeshData {
  positions: Float32Array; // xyz per vertex
  index: Uint32Array | null; // 3 per triangle; null = non-indexed
  faceIds: Int32Array | null; // per triangle: B-rep face id (STEP), null for STL
}

export interface PreparedMesh {
  verts: Float64Array;
  tris: Uint32Array;
  normals: Float64Array;
  faceIds: Int32Array | null;
  edgeA: Uint32Array;
  edgeB: Uint32Array;
  edgeT1: Int32Array;
  edgeT2: Int32Array; // -1: boundary, -2: non-manifold
  bboxMin: Vec3;
  bboxMax: Vec3;
  triCount: number;
  edgeCount: number;
}

export interface ViewSpec {
  dir: Vec3; // direction the camera looks
  up: Vec3;
}

export interface LineOptions {
  silhouette: boolean;
  creases: boolean;
  creaseAngle: number; // degrees
  useBrepEdges: boolean; // STEP: use B-rep face boundaries as creases
  tangentEdges: boolean; // STEP: also tangent face boundaries
  boundary: boolean;
  wireframe: boolean; // every mesh edge
  wireFlat: number; // degrees: skip wireframe edges flatter than this (diagonals of flat faces)
  contours: boolean;
  contourAxes: (0 | 1 | 2)[]; // several axes = a grid of slices
  contourStep: number; // model units
  hidden: boolean;
  resolution: number; // depth buffer pixels on the long side
  hiddenTol: number; // in pixels
  // --- options after stl2svg (all optional; defaults keep the old behaviour)
  contourCount?: number; // > 0: this many slices evenly over the model instead of contourStep
  wireReduce?: number; // 0..100: snap vertices to a coarser grid before drawing the wireframe
  hiddenOutline?: boolean; // remove hidden silhouette / crease / boundary lines (default true)
  hiddenContour?: boolean; // remove hidden slice lines (default true)
  hiddenWire?: boolean; // remove hidden wireframe lines (default true)
  mode?: 'lines' | 'opart';
  opart?: OpartOptions;
}

/** Op-art: parallel lines displaced by the model's height (depth) as seen from the view. */
export interface OpartOptions {
  lines: number; // number of parallel lines
  amplitude: number; // displacement, in line spacings (clamped so lines never cross)
  smooth: number; // passes of a 3x3 mean filter on the height map
  invert: boolean;
  margin: number; // % of the model size added around it
}

export interface LineResult {
  polylines: Float64Array[]; // x,y pairs in view plane, model units
  bounds: [number, number, number, number]; // minx, miny, maxx, maxy
  counts: { silhouette: number; crease: number; boundary: number; wire: number; contour: number; segments: number };
  info?: string;
}

// ------------------------------------------------------------------ prepare

export function prepareMesh(mesh: MeshData): PreparedMesh {
  const pos = mesh.positions;
  const nIn = pos.length / 3;
  const triIn = mesh.index ? mesh.index.length / 3 : nIn / 3;
  const idx = (k: number) => (mesh.index ? mesh.index[k] : k);

  const mn: Vec3 = [Infinity, Infinity, Infinity];
  const mx: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nIn; i++) {
    for (let a = 0; a < 3; a++) {
      const v = pos[i * 3 + a];
      if (v < mn[a]) mn[a] = v;
      if (v > mx[a]) mx[a] = v;
    }
  }
  if (nIn === 0) throw new Error('メッシュが空です');
  const diag = Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) || 1;

  // weld coincident vertices
  const inv = 1 / (diag * 1e-7);
  const map = new Map<string, number>();
  const remap = new Uint32Array(nIn);
  const vlist: number[] = [];
  for (let i = 0; i < nIn; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const key = Math.round(x * inv) + ',' + Math.round(y * inv) + ',' + Math.round(z * inv);
    let id = map.get(key);
    if (id === undefined) {
      id = vlist.length / 3;
      map.set(key, id);
      vlist.push(x, y, z);
    }
    remap[i] = id;
  }
  const verts = Float64Array.from(vlist);
  const nV = verts.length / 3;

  // triangles + normals (drop degenerate)
  const tl: number[] = [];
  const nl: number[] = [];
  const fl: number[] = [];
  for (let t = 0; t < triIn; t++) {
    const a = remap[idx(t * 3)], b = remap[idx(t * 3 + 1)], c = remap[idx(t * 3 + 2)];
    if (a === b || b === c || c === a) continue;
    const ux = verts[b * 3] - verts[a * 3], uy = verts[b * 3 + 1] - verts[a * 3 + 1], uz = verts[b * 3 + 2] - verts[a * 3 + 2];
    const vx = verts[c * 3] - verts[a * 3], vy = verts[c * 3 + 1] - verts[a * 3 + 1], vz = verts[c * 3 + 2] - verts[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-30) continue;
    tl.push(a, b, c);
    nl.push(nx / l, ny / l, nz / l);
    if (mesh.faceIds) fl.push(mesh.faceIds[t]);
  }
  const tris = Uint32Array.from(tl);
  const normals = Float64Array.from(nl);
  const triCount = tris.length / 3;

  // edges
  const emap = new Map<number, number>();
  const eA: number[] = [], eB: number[] = [], eT1: number[] = [], eT2: number[] = [];
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const p = tris[t * 3 + k], q = tris[t * 3 + ((k + 1) % 3)];
      const lo = p < q ? p : q, hi = p < q ? q : p;
      const key = lo * nV + hi;
      const e = emap.get(key);
      if (e === undefined) {
        emap.set(key, eA.length);
        eA.push(lo); eB.push(hi); eT1.push(t); eT2.push(-1);
      } else if (eT2[e] === -1) {
        eT2[e] = t;
      } else {
        eT2[e] = -2;
      }
    }
  }

  return {
    verts, tris, normals,
    faceIds: mesh.faceIds ? Int32Array.from(fl) : null,
    edgeA: Uint32Array.from(eA), edgeB: Uint32Array.from(eB),
    edgeT1: Int32Array.from(eT1), edgeT2: Int32Array.from(eT2),
    bboxMin: mn, bboxMax: mx, triCount, edgeCount: eA.length,
  };
}

// ------------------------------------------------------------------ helpers

class Buf {
  a: Float64Array;
  n = 0;
  constructor(cap = 1024) { this.a = new Float64Array(cap); }
  push6(a: number, b: number, c: number, d: number, e: number, f: number) {
    if (this.n + 6 > this.a.length) {
      const na = new Float64Array(this.a.length * 2);
      na.set(this.a);
      this.a = na;
    }
    const a_ = this.a, n = this.n;
    a_[n] = a; a_[n + 1] = b; a_[n + 2] = c; a_[n + 3] = d; a_[n + 4] = e; a_[n + 5] = f;
    this.n += 6;
  }
  push4(a: number, b: number, c: number, d: number) {
    if (this.n + 4 > this.a.length) {
      const na = new Float64Array(this.a.length * 2);
      na.set(this.a);
      this.a = na;
    }
    const a_ = this.a, n = this.n;
    a_[n] = a; a_[n + 1] = b; a_[n + 2] = c; a_[n + 3] = d;
    this.n += 4;
  }
}

function norm(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function viewBasis(view: ViewSpec): { f: Vec3; r: Vec3; u: Vec3 } {
  const f = norm(view.dir);
  let up = norm(view.up);
  if (Math.abs(f[0] * up[0] + f[1] * up[1] + f[2] * up[2]) > 0.999) {
    up = Math.abs(f[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
  }
  const r = norm(cross(f, up));
  const u = cross(r, f);
  return { f, r, u };
}

// ------------------------------------------------------------------ generate

export function generateLines(
  pm: PreparedMesh,
  view: ViewSpec,
  opts: LineOptions,
  onProgress?: (p: number, msg: string) => void,
): LineResult {
  const { f, r, u } = viewBasis(view);
  const V = pm.verts, N = pm.normals;
  const cx = (pm.bboxMin[0] + pm.bboxMax[0]) / 2;
  const cy = (pm.bboxMin[1] + pm.bboxMax[1]) / 2;
  const cz = (pm.bboxMin[2] + pm.bboxMax[2]) / 2;

  if (opts.mode === 'opart') return generateOpart(pm, view, opts.opart ?? { lines: 60, amplitude: 3, smooth: 8, invert: false, margin: 10 }, opts, onProgress);
  // 0: outline (silhouette, crease, boundary)  1: slices  2: wireframe
  const segsCat = [new Buf(1 << 14), new Buf(1 << 10), new Buf(1 << 10)];
  const reduce = opts.wireframe ? Math.max(0, Math.min(100, opts.wireReduce ?? 0)) : 0;
  const counts = { silhouette: 0, crease: 0, boundary: 0, wire: 0, contour: 0, segments: 0 };
  const cosCrease = Math.cos((opts.creaseAngle * Math.PI) / 180);
  const cosBrep = Math.cos((1 * Math.PI) / 180);
  const cosFlat = Math.cos((Math.max(0, opts.wireFlat) * Math.PI) / 180);
  const useBrep = !!(pm.faceIds && opts.useBrepEdges);

  onProgress?.(0.05, '稜線を抽出中');
  for (let e = 0; e < pm.edgeCount; e++) {
    const t1 = pm.edgeT1[e], t2 = pm.edgeT2[e];
    let take = false;
    let cat = 0;
    const wireAll = opts.wireframe && reduce <= 0;
    if (t2 === -1) {
      if (opts.boundary || wireAll) { take = true; counts.boundary++; if (!opts.boundary) cat = 2; }
    } else if (t2 === -2) {
      if (opts.creases || opts.boundary || wireAll) { take = true; counts.crease++; if (!opts.creases && !opts.boundary) cat = 2; }
    } else {
      const d = N[t1 * 3] * N[t2 * 3] + N[t1 * 3 + 1] * N[t2 * 3 + 1] + N[t1 * 3 + 2] * N[t2 * 3 + 2];
      if (opts.creases) {
        if (useBrep) {
          if (pm.faceIds![t1] !== pm.faceIds![t2] && (opts.tangentEdges || d < cosBrep)) take = true;
        } else if (d < cosCrease) take = true;
        if (take) counts.crease++;
      }
      if (!take && opts.silhouette) {
        const s1 = N[t1 * 3] * f[0] + N[t1 * 3 + 1] * f[1] + N[t1 * 3 + 2] * f[2];
        const s2 = N[t2 * 3] * f[0] + N[t2 * 3 + 1] * f[1] + N[t2 * 3 + 2] * f[2];
        if (s1 > 0 !== s2 > 0) { take = true; counts.silhouette++; }
      }
      if (!take && wireAll && (opts.wireFlat <= 0 || d < cosFlat)) { take = true; cat = 2; counts.wire++; }
    }
    if (take) {
      const a = pm.edgeA[e] * 3, b = pm.edgeB[e] * 3;
      segsCat[cat].push6(V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2]);
    }
  }

  // Coarse wireframe (stl2svg 「間引き」): snap the vertices to a grid, keep the
  // triangles that survive, draw each of their edges once.
  let wireCell = 0;
  if (reduce > 0) {
    const ext = Math.max(pm.bboxMax[0] - pm.bboxMin[0], pm.bboxMax[1] - pm.bboxMin[1], pm.bboxMax[2] - pm.bboxMin[2]) || 1;
    const div = Math.max(8, Math.round(120 - reduce * 1.12));
    wireCell = ext / div;
    const nv = V.length / 3;
    const key = new Float64Array(nv);
    const G = div + 3;
    for (let i = 0; i < nv; i++) {
      const gx = Math.round((V[i * 3] - pm.bboxMin[0]) / wireCell) + 1;
      const gy = Math.round((V[i * 3 + 1] - pm.bboxMin[1]) / wireCell) + 1;
      const gz = Math.round((V[i * 3 + 2] - pm.bboxMin[2]) / wireCell) + 1;
      key[i] = (gx * G + gy) * G + gz;
    }
    const seen = new Set<number>();
    const T = pm.tris;
    const K = G * G * G;
    const pt = (k: number): Vec3 => {
      const gz = k % G, gy = Math.floor(k / G) % G, gx = Math.floor(k / (G * G));
      return [pm.bboxMin[0] + (gx - 1) * wireCell, pm.bboxMin[1] + (gy - 1) * wireCell, pm.bboxMin[2] + (gz - 1) * wireCell];
    };
    for (let t = 0; t < pm.triCount; t++) {
      const k0 = key[T[t * 3]], k1 = key[T[t * 3 + 1]], k2 = key[T[t * 3 + 2]];
      if (k0 === k1 || k1 === k2 || k2 === k0) continue;
      for (const [a, b] of [[k0, k1], [k1, k2], [k2, k0]]) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        const id = lo * K + hi;
        if (seen.has(id)) continue;
        seen.add(id);
        const A = pt(lo), B = pt(hi);
        segsCat[2].push6(A[0], A[1], A[2], B[0], B[1], B[2]);
        counts.wire++;
      }
    }
  }

  if (opts.contours && opts.contourStep > 0) {
    onProgress?.(0.15, '等高線を計算中');
    for (const ax of opts.contourAxes) {
      const lo = pm.bboxMin[ax], hi = pm.bboxMax[ax];
      const nFix = Math.round(opts.contourCount ?? 0);
      const step = nFix > 0 ? (hi - lo) / (nFix + 1) : opts.contourStep;
      const base = nFix > 0 ? lo + step : lo + step / 2;
      const kMax = nFix > 0 ? nFix - 1 : Infinity;
      if (!(step > 0)) continue;
      if ((hi - lo) / step > 20000) throw new Error('等高線の間隔が細かすぎます');
      const T = pm.tris;
      for (let t = 0; t < pm.triCount; t++) {
        const i0 = T[t * 3] * 3, i1 = T[t * 3 + 1] * 3, i2 = T[t * 3 + 2] * 3;
        const s0 = V[i0 + ax], s1 = V[i1 + ax], s2 = V[i2 + ax];
        const tmin = Math.min(s0, s1, s2), tmax = Math.max(s0, s1, s2);
        const k0 = Math.max(0, Math.ceil((tmin - base) / step));
        const k1 = Math.min(kMax, Math.floor((tmax - base) / step));
        for (let k = k0; k <= k1; k++) {
          const L = base + k * step;
          const a0 = s0 > L, a1 = s1 > L, a2 = s2 > L;
          if (a0 === a1 && a1 === a2) continue;
          const pts: number[] = [];
          const cut = (ia: number, ib: number, sa: number, sb: number) => {
            const w = (L - sa) / (sb - sa);
            pts.push(V[ia] + (V[ib] - V[ia]) * w, V[ia + 1] + (V[ib + 1] - V[ia + 1]) * w, V[ia + 2] + (V[ib + 2] - V[ia + 2]) * w);
          };
          if (a0 !== a1) cut(i0, i1, s0, s1);
          if (a1 !== a2) cut(i1, i2, s1, s2);
          if (a2 !== a0) cut(i2, i0, s2, s0);
          if (pts.length === 6) {
            segsCat[1].push6(pts[0], pts[1], pts[2], pts[3], pts[4], pts[5]);
            counts.contour++;
          }
        }
      }
    }
  }

  const nSeg = segsCat[0].n / 6 + segsCat[1].n / 6 + segsCat[2].n / 6;
  counts.segments = nSeg;
  const out = new Buf(Math.max(1024, nSeg * 4));
  const hideCat = [opts.hiddenOutline ?? true, opts.hiddenContour ?? true, opts.hiddenWire ?? true].map((h) => opts.hidden && h);

  let db: DepthBuf | null = null;
  if (hideCat.some(Boolean) && pm.triCount > 0) {
    onProgress?.(0.25, '深度バッファを描画中');
    db = buildDepth(pm, f, r, u, [cx, cy, cz], opts.resolution);
    onProgress?.(0.6, '隠線を判定中');
  }
  const vis = new Uint8Array(65536);
  for (let c = 0; c < 3; c++) {
    const S = segsCat[c].a, n = segsCat[c].n / 6;
    // snapped wireframe lines float up to half a cell off the surface
    const eps = db ? Math.max(opts.hiddenTol * db.pix, c === 2 ? wireCell * 0.9 : 0) : 0;
    for (let s = 0; s < n; s++) {
      const o = s * 6;
      const p0 = project(S[o] - cx, S[o + 1] - cy, S[o + 2] - cz, f, r, u);
      const p1 = project(S[o + 3] - cx, S[o + 4] - cy, S[o + 5] - cz, f, r, u);
      if (db && hideCat[c]) clipVisible(db, p0, p1, eps, vis, out);
      else out.push4(p0[0], p0[1], p1[0], p1[1]);
    }
  }

  onProgress?.(0.85, '線をつないでいます');
  const diag = Math.hypot(pm.bboxMax[0] - pm.bboxMin[0], pm.bboxMax[1] - pm.bboxMin[1], pm.bboxMax[2] - pm.bboxMin[2]) || 1;
  const polylines = chainSegments(out.a.subarray(0, out.n), diag * 1e-7);
  onProgress?.(1, '完了');
  return { polylines, bounds: boundsOf(polylines), counts };
}

function boundsOf(polylines: Float64Array[]): [number, number, number, number] {
  const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const pl of polylines) {
    for (let i = 0; i < pl.length; i += 2) {
      if (pl[i] < bounds[0]) bounds[0] = pl[i];
      if (pl[i + 1] < bounds[1]) bounds[1] = pl[i + 1];
      if (pl[i] > bounds[2]) bounds[2] = pl[i];
      if (pl[i + 1] > bounds[3]) bounds[3] = pl[i + 1];
    }
  }
  return bounds;
}

// ------------------------------------------------------------------ op-art

function generateOpart(
  pm: PreparedMesh,
  view: ViewSpec,
  op: OpartOptions,
  opts: LineOptions,
  onProgress?: (p: number, msg: string) => void,
): LineResult {
  const { f, r, u } = viewBasis(view);
  const c: Vec3 = [(pm.bboxMin[0] + pm.bboxMax[0]) / 2, (pm.bboxMin[1] + pm.bboxMax[1]) / 2, (pm.bboxMin[2] + pm.bboxMax[2]) / 2];
  const counts = { silhouette: 0, crease: 0, boundary: 0, wire: 0, contour: 0, segments: 0 };
  onProgress?.(0.2, '高さマップを作成中');
  const res = Math.max(100, Math.min(800, Math.round(opts.resolution / 5)));
  const db = buildDepth(pm, f, r, u, c, res);
  const { W, H, buf } = db;
  let dmin = Infinity, dmax = -Infinity;
  for (let k = 0; k < buf.length; k++) {
    const d = buf[k];
    if (d === Infinity) continue;
    if (d < dmin) dmin = d;
    if (d > dmax) dmax = d;
  }
  const span = dmax - dmin || 1;
  // height: nearest point = 1, farthest visible point = 0.1, background = 0
  let h = new Float32Array(W * H);
  for (let k = 0; k < buf.length; k++) {
    const v = buf[k] === Infinity ? 0 : 0.1 + (0.9 * (dmax - buf[k])) / span;
    h[k] = op.invert ? 1 - v : v;
  }
  const bg = op.invert ? 1 : 0;
  onProgress?.(0.45, '高さマップを平滑化中');
  for (let pass = 0; pass < Math.max(0, Math.round(op.smooth)); pass++) {
    const nh = new Float32Array(W * H);
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        let sum = 0;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj;
            sum += ii < 0 || jj < 0 || ii >= W || jj >= H ? bg : h[jj * W + ii];
          }
        }
        nh[j * W + i] = sum / 9;
      }
    }
    h = nh;
  }
  const sample = (x: number, y: number) => {
    const fx = (x - db.ox) / db.pix - 0.5, fy = (y - db.oy) / db.pix - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy);
    const tx = fx - i, ty = fy - j;
    const at = (ii: number, jj: number) => (ii < 0 || jj < 0 || ii >= W || jj >= H ? bg : h[jj * W + ii]);
    return (at(i, j) * (1 - tx) + at(i + 1, j) * tx) * (1 - ty) + (at(i, j + 1) * (1 - tx) + at(i + 1, j + 1) * tx) * ty;
  };

  // frame = model outline in the view + margin
  const x0m = db.ox + 4 * db.pix, y0m = db.oy + 4 * db.pix;
  const x1m = db.ox + (W - 4) * db.pix, y1m = db.oy + (H - 4) * db.pix;
  const m = (Math.max(x1m - x0m, y1m - y0m) * Math.max(0, op.margin)) / 100;
  const X0 = x0m - m, X1 = x1m + m, Y0 = y0m - m, Y1 = y1m + m;
  const n = Math.max(2, Math.round(op.lines));
  const sp = (Y1 - Y0) / (n - 1);
  const nx = Math.max(50, Math.round(((X1 - X0) / db.pix) * 1.5));
  const hs: Float32Array[] = [];
  for (let l = 0; l < n; l++) {
    const row = new Float32Array(nx + 1);
    const y = Y0 + l * sp;
    for (let i = 0; i <= nx; i++) row[i] = sample(X0 + ((X1 - X0) * i) / nx, y);
    hs.push(row);
  }
  // lines must not touch: amp * (h_lower - h_upper) < 0.9 spacing
  let dh = 0;
  for (let l = 0; l + 1 < n; l++) for (let i = 0; i <= nx; i++) dh = Math.max(dh, hs[l][i] - hs[l + 1][i]);
  const amp = Math.max(0, Math.min(op.amplitude, dh > 0 ? 0.9 / dh : Infinity));
  onProgress?.(0.8, '線を作成中');
  const polylines: Float64Array[] = [];
  for (let l = 0; l < n; l++) {
    const pl = new Float64Array((nx + 1) * 2);
    const y = Y0 + l * sp;
    for (let i = 0; i <= nx; i++) {
      const k = l % 2 ? nx - i : i; // serpentine
      pl[i * 2] = X0 + ((X1 - X0) * k) / nx;
      pl[i * 2 + 1] = y + amp * sp * hs[l][k];
    }
    polylines.push(pl);
  }
  counts.contour = n;
  onProgress?.(1, '完了');
  const info = amp < op.amplitude - 1e-9 ? `変位量を ${amp.toFixed(2)}（線間隔の倍）に抑えました（線が重ならないように）` : undefined;
  return { polylines, bounds: boundsOf(polylines), counts, info };
}

function project(x: number, y: number, z: number, f: Vec3, r: Vec3, u: Vec3): [number, number, number] {
  return [x * r[0] + y * r[1] + z * r[2], x * u[0] + y * u[1] + z * u[2], x * f[0] + y * f[1] + z * f[2]];
}

// ------------------------------------------------------------------ depth buffer

interface DepthBuf {
  buf: Float32Array;
  W: number;
  H: number;
  ox: number;
  oy: number;
  pix: number;
}

function buildDepth(pm: PreparedMesh, f: Vec3, r: Vec3, u: Vec3, c: Vec3, res: number): DepthBuf {
  const V = pm.verts;
  const nv = V.length / 3;
  const px = new Float64Array(nv), py = new Float64Array(nv), pz = new Float64Array(nv);
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (let i = 0; i < nv; i++) {
    const p = project(V[i * 3] - c[0], V[i * 3 + 1] - c[1], V[i * 3 + 2] - c[2], f, r, u);
    px[i] = p[0]; py[i] = p[1]; pz[i] = p[2];
    if (p[0] < minx) minx = p[0];
    if (p[0] > maxx) maxx = p[0];
    if (p[1] < miny) miny = p[1];
    if (p[1] > maxy) maxy = p[1];
  }
  const span = Math.max(maxx - minx, maxy - miny) || 1;
  const pix = span / Math.max(16, res - 8);
  const W = Math.ceil((maxx - minx) / pix) + 8;
  const H = Math.ceil((maxy - miny) / pix) + 8;
  const ox = minx - 4 * pix, oy = miny - 4 * pix;
  const buf = new Float32Array(W * H).fill(Infinity);
  for (let i = 0; i < nv; i++) {
    px[i] = (px[i] - ox) / pix;
    py[i] = (py[i] - oy) / pix;
  }
  const T = pm.tris;
  for (let t = 0; t < pm.triCount; t++) {
    const a = T[t * 3], b = T[t * 3 + 1], cc = T[t * 3 + 2];
    const x0 = px[a], y0 = py[a], z0 = pz[a];
    const x1 = px[b], y1 = py[b], z1 = pz[b];
    const x2 = px[cc], y2 = py[cc], z2 = pz[cc];
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    const xmin = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const xmax = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const ymin = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const ymax = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (xmax - xmin <= 1 && ymax - ymin <= 1) {
      // sub-pixel triangle: splat its vertices so it does not leave pinholes
      splat(buf, W, H, x0, y0, z0);
      splat(buf, W, H, x1, y1, z1);
      splat(buf, W, H, x2, y2, z2);
    }
    if (Math.abs(area) < 1e-12) continue;
    const ia = 1 / area;
    for (let j = ymin; j <= ymax; j++) {
      const yc = j + 0.5;
      for (let i = xmin; i <= xmax; i++) {
        const xc = i + 0.5;
        const w0 = ((x1 - xc) * (y2 - yc) - (x2 - xc) * (y1 - yc)) * ia;
        if (w0 < -1e-7) continue;
        const w1 = ((x2 - xc) * (y0 - yc) - (x0 - xc) * (y2 - yc)) * ia;
        if (w1 < -1e-7) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-7) continue;
        const z = w0 * z0 + w1 * z1 + w2 * z2;
        const k = j * W + i;
        if (z < buf[k]) buf[k] = z;
      }
    }
  }
  // fill isolated holes (pixels missed between triangles)
  const copy = buf.slice();
  for (let j = 1; j < H - 1; j++) {
    for (let i = 1; i < W - 1; i++) {
      const k = j * W + i;
      if (copy[k] !== Infinity) continue;
      let n = 0, m = -Infinity;
      const nb = [copy[k - 1], copy[k + 1], copy[k - W], copy[k + W]];
      for (const v of nb) if (v !== Infinity) { n++; if (v > m) m = v; }
      if (n >= 3) buf[k] = m;
    }
  }
  return { buf, W, H, ox, oy, pix };
}

function splat(buf: Float32Array, W: number, H: number, x: number, y: number, z: number) {
  const i = Math.floor(x), j = Math.floor(y);
  if (i < 0 || j < 0 || i >= W || j >= H) return;
  const k = j * W + i;
  if (z < buf[k]) buf[k] = z;
}

function isVisible(db: DepthBuf, x: number, y: number, d: number, eps: number): boolean {
  const i = Math.floor((x - db.ox) / db.pix), j = Math.floor((y - db.oy) / db.pix);
  const { buf, W, H } = db;
  const lim = d - eps;
  for (let dj = -1; dj <= 1; dj++) {
    const jj = j + dj;
    if (jj < 0 || jj >= H) return true;
    for (let di = -1; di <= 1; di++) {
      const ii = i + di;
      if (ii < 0 || ii >= W) return true;
      if (buf[jj * W + ii] >= lim) return true;
    }
  }
  return false;
}

function clipVisible(
  db: DepthBuf,
  p0: [number, number, number],
  p1: [number, number, number],
  eps: number,
  visIn: Uint8Array,
  out: Buf,
) {
  const lenPx = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / db.pix;
  const n = Math.max(1, Math.ceil(lenPx / 0.5));
  const vis = n + 1 <= visIn.length ? visIn : new Uint8Array(n + 1);
  let any = false, all = true;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const v = isVisible(db, p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t, p0[2] + (p1[2] - p0[2]) * t, eps);
    vis[k] = v ? 1 : 0;
    if (v) any = true; else all = false;
  }
  if (all) { out.push4(p0[0], p0[1], p1[0], p1[1]); return; }
  if (!any) return;
  if (n >= 4) {
    // bridge single hidden samples between visible ones
    for (let k = 1; k < n; k++) if (!vis[k] && vis[k - 1] && vis[k + 1]) vis[k] = 1;
    // drop isolated visible specks
    let k = 0;
    while (k <= n) {
      if (!vis[k]) { k++; continue; }
      let e = k;
      while (e + 1 <= n && vis[e + 1]) e++;
      if (e - k < 2) for (let q = k; q <= e; q++) vis[q] = 0;
      k = e + 1;
    }
  }
  let k = 0;
  while (k <= n) {
    if (!vis[k]) { k++; continue; }
    let e = k;
    while (e + 1 <= n && vis[e + 1]) e++;
    if (e > k) {
      const ta = k / n, tb = e / n;
      out.push4(
        p0[0] + (p1[0] - p0[0]) * ta, p0[1] + (p1[1] - p0[1]) * ta,
        p0[0] + (p1[0] - p0[0]) * tb, p0[1] + (p1[1] - p0[1]) * tb,
      );
    }
    k = e + 1;
  }
}

// ------------------------------------------------------------------ chaining

/** Join 2D segments (x0,y0,x1,y1 ...) sharing endpoints into polylines. */
export function chainSegments(seg: Float64Array, tol: number): Float64Array[] {
  const nSeg = seg.length / 4;
  const inv = 1 / tol;
  const nodeMap = new Map<string, number>();
  const nodeX: number[] = [], nodeY: number[] = [];
  const segN = new Int32Array(nSeg * 2);
  const nodeOf = (x: number, y: number) => {
    const key = Math.round(x * inv) + ',' + Math.round(y * inv);
    let id = nodeMap.get(key);
    if (id === undefined) {
      id = nodeX.length;
      nodeMap.set(key, id);
      nodeX.push(x); nodeY.push(y);
    }
    return id;
  };
  let kept = 0;
  for (let s = 0; s < nSeg; s++) {
    const a = nodeOf(seg[s * 4], seg[s * 4 + 1]);
    const b = nodeOf(seg[s * 4 + 2], seg[s * 4 + 3]);
    segN[s * 2] = a; segN[s * 2 + 1] = b;
    if (a !== b) kept++;
  }
  const nN = nodeX.length;
  // adjacency (CSR), skipping duplicate segments between the same nodes
  const seen = new Set<number>();
  const valid = new Uint8Array(nSeg);
  const deg = new Int32Array(nN + 1);
  for (let s = 0; s < nSeg; s++) {
    const a = segN[s * 2], b = segN[s * 2 + 1];
    if (a === b) continue;
    const key = Math.min(a, b) * nN + Math.max(a, b);
    if (seen.has(key)) continue;
    seen.add(key);
    valid[s] = 1;
    deg[a]++; deg[b]++;
  }
  void kept;
  const start = new Int32Array(nN + 1);
  for (let i = 0; i < nN; i++) start[i + 1] = start[i] + deg[i];
  const fillp = start.slice(0, nN);
  const adj = new Int32Array(start[nN]);
  for (let s = 0; s < nSeg; s++) {
    if (!valid[s]) continue;
    adj[fillp[segN[s * 2]]++] = s;
    adj[fillp[segN[s * 2 + 1]]++] = s;
  }
  const used = new Uint8Array(nSeg);
  const cursor = start.slice(0, nN);
  const nextUnused = (node: number) => {
    while (cursor[node] < start[node + 1]) {
      const s = adj[cursor[node]];
      if (!used[s]) return s;
      cursor[node]++;
    }
    return -1;
  };
  const result: Float64Array[] = [];
  const walk = (startNode: number) => {
    const pts: number[] = [nodeX[startNode], nodeY[startNode]];
    let node = startNode;
    for (;;) {
      const s = nextUnused(node);
      if (s < 0) break;
      used[s] = 1;
      node = segN[s * 2] === node ? segN[s * 2 + 1] : segN[s * 2];
      pts.push(nodeX[node], nodeY[node]);
    }
    if (pts.length >= 4) result.push(Float64Array.from(pts));
  };
  // start at odd-degree nodes first so chains run end to end
  for (let i = 0; i < nN; i++) if ((start[i + 1] - start[i]) % 2 === 1) while (nextUnused(i) >= 0) walk(i);
  for (let i = 0; i < nN; i++) while (nextUnused(i) >= 0) walk(i);
  return result;
}
