import type { MeshData } from './lines';

interface OcctMesh {
  attributes: { position: { array: ArrayLike<number> } };
  index?: { array: ArrayLike<number> };
  brep_faces?: { first: number; last: number }[];
}
export interface OcctResult {
  success: boolean;
  meshes: OcctMesh[];
}

/** Merge occt-import-js meshes into one MeshData; B-rep faces become faceIds. */
export function occtToMesh(res: OcctResult): MeshData {
  if (!res.success || !res.meshes?.length) throw new Error('STEP/IGES を読めませんでした');
  let nPos = 0, nIdx = 0;
  for (const m of res.meshes) {
    nPos += m.attributes.position.array.length;
    nIdx += m.index ? m.index.array.length : m.attributes.position.array.length / 3;
  }
  const positions = new Float32Array(nPos);
  const index = new Uint32Array(nIdx);
  const faceIds = new Int32Array(nIdx / 3).fill(-1);
  let po = 0, io = 0, faceBase = 0;
  for (const m of res.meshes) {
    const p = m.attributes.position.array;
    positions.set(p as ArrayLike<number>, po);
    const vbase = po / 3;
    const tbase = io / 3;
    const ia = m.index ? m.index.array : null;
    const ni = ia ? ia.length : p.length / 3;
    for (let k = 0; k < ni; k++) index[io + k] = vbase + (ia ? ia[k] : k);
    let maxFace = 0;
    if (m.brep_faces) {
      m.brep_faces.forEach((f, fi) => {
        for (let t = f.first; t <= f.last; t++) faceIds[tbase + t] = faceBase + fi;
        maxFace = fi + 1;
      });
    }
    // triangles not covered by a B-rep face get their own id per mesh
    for (let t = 0; t < ni / 3; t++) if (faceIds[tbase + t] < 0) faceIds[tbase + t] = faceBase + maxFace;
    faceBase += maxFace + 1;
    po += p.length;
    io += ni;
  }
  return { positions, index, faceIds };
}
