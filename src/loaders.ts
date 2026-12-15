import { BufferGeometry, Mesh } from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import type { MeshData } from './core/lines';
import { occtToMesh, type OcctResult } from './core/occt';

let occtWorker: Worker | null = null;
let occtSeq = 0;
const occtWait = new Map<number, { resolve: (r: OcctResult) => void; reject: (e: Error) => void }>();

function readCad(format: 'step' | 'iges' | 'brep', buffer: ArrayBuffer, quality: number): Promise<OcctResult> {
  if (!occtWorker) {
    occtWorker = new Worker(`${import.meta.env.BASE_URL}occt/occt-worker.js`);
    occtWorker.onmessage = (ev) => {
      const w = occtWait.get(ev.data.id);
      if (!w) return;
      occtWait.delete(ev.data.id);
      if (ev.data.error) w.reject(new Error(ev.data.error));
      else w.resolve(ev.data.result);
    };
    occtWorker.onerror = (e) => {
      for (const w of occtWait.values()) w.reject(new Error(e.message || 'occt worker error'));
      occtWait.clear();
      occtWorker = null;
    };
  }
  const id = ++occtSeq;
  return new Promise((resolve, reject) => {
    occtWait.set(id, { resolve, reject });
    occtWorker!.postMessage(
      {
        id, format, buffer,
        params: {
          linearUnit: 'millimeter',
          linearDeflectionType: 'bounding_box_ratio',
          linearDeflection: 0.001 * quality,
          angularDeflection: 0.5 * quality,
        },
      },
      [buffer],
    );
  });
}

function geometryToMesh(g: BufferGeometry): MeshData {
  const pos = g.getAttribute('position');
  const positions = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    positions[i * 3] = pos.getX(i);
    positions[i * 3 + 1] = pos.getY(i);
    positions[i * 3 + 2] = pos.getZ(i);
  }
  const idx = g.getIndex();
  return { positions, index: idx ? Uint32Array.from(idx.array as ArrayLike<number>) : null, faceIds: null };
}

/** quality: 1 = normal, smaller = finer tessellation for STEP/IGES */
export async function loadModel(file: File, quality = 1): Promise<MeshData> {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const buf = await file.arrayBuffer();
  if (ext === 'stl') {
    return geometryToMesh(new STLLoader().parse(buf));
  }
  if (ext === 'obj') {
    const obj = new OBJLoader().parse(new TextDecoder().decode(buf));
    const parts: MeshData[] = [];
    obj.updateMatrixWorld(true);
    obj.traverse((o) => {
      if ((o as Mesh).isMesh) {
        const g = ((o as Mesh).geometry as BufferGeometry).clone().applyMatrix4(o.matrixWorld);
        parts.push(geometryToMesh(g.index ? g.toNonIndexed() : g));
      }
    });
    if (!parts.length) throw new Error('OBJ にメッシュがありません');
    const n = parts.reduce((s, p) => s + p.positions.length, 0);
    const positions = new Float32Array(n);
    let o = 0;
    for (const p of parts) { positions.set(p.positions, o); o += p.positions.length; }
    return { positions, index: null, faceIds: null };
  }
  if (ext === 'step' || ext === 'stp') return occtToMesh(await readCad('step', buf, quality));
  if (ext === 'iges' || ext === 'igs') return occtToMesh(await readCad('iges', buf, quality));
  if (ext === 'brep') return occtToMesh(await readCad('brep', buf, quality));
  throw new Error(`対応していない形式です: .${ext}（STL / STEP / IGES / OBJ）`);
}
