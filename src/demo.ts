import type { MeshData } from './core/lines';

// A small demo part: base plate, tower with a roof, cylinder boss.
function box(o: number[], x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) {
  const v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  for (const t of f) for (const i of t) o.push(...v[i]);
}
function cylinder(o: number[], cx: number, cy: number, z0: number, z1: number, r: number, n: number) {
  for (let i = 0; i < n; i++) {
    const a0 = (2 * Math.PI * i) / n, a1 = (2 * Math.PI * (i + 1)) / n;
    const p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)], p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1)];
    o.push(p0[0], p0[1], z0, p1[0], p1[1], z0, p1[0], p1[1], z1);
    o.push(p0[0], p0[1], z0, p1[0], p1[1], z1, p0[0], p0[1], z1);
    o.push(cx, cy, z1, p0[0], p0[1], z1, p1[0], p1[1], z1);
    o.push(cx, cy, z0, p1[0], p1[1], z0, p0[0], p0[1], z0);
  }
}
function roof(o: number[], x0: number, y0: number, x1: number, y1: number, z0: number, z1: number) {
  const ym = (y0 + y1) / 2;
  const A = [x0, y0, z0], B = [x1, y0, z0], C = [x1, y1, z0], D = [x0, y1, z0], E = [x0, ym, z1], F = [x1, ym, z1];
  const tris = [[A, B, F], [A, F, E], [C, D, E], [C, E, F], [A, E, D], [B, C, F], [A, D, C], [A, C, B]];
  for (const t of tris) for (const p of t) o.push(...p);
}

export function demoMesh(): MeshData {
  const o: number[] = [];
  box(o, 0, 0, 0, 60, 40, 6);
  box(o, 6, 8, 6, 26, 32, 26);
  roof(o, 6, 8, 26, 32, 26, 36);
  cylinder(o, 44, 20, 6, 22, 9, 48);
  box(o, 36, 2, 6, 58, 6, 10);
  return { positions: Float32Array.from(o), index: null, faceIds: null };
}
