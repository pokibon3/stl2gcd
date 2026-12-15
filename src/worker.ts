// Line generation worker: keeps the prepared mesh, answers "run" requests.
import { prepareMesh, generateLines, type PreparedMesh } from './core/lines';
import { imageToLines, type GrayImage } from './core/image';

let pm: PreparedMesh | null = null;
let img: GrayImage | null = null;

self.onmessage = (ev: MessageEvent) => {
  const m = ev.data;
  try {
    if (m.type === 'mesh') {
      pm = prepareMesh(m.mesh);
      self.postMessage({ type: 'meshReady', triCount: pm.triCount, edgeCount: pm.edgeCount, bboxMin: pm.bboxMin, bboxMax: pm.bboxMax });
    } else if (m.type === 'image') {
      img = m.image;
    } else if (m.type === 'runImage') {
      if (!img) throw new Error('画像が読み込まれていません');
      const r = imageToLines(img, m.opts, (p, msg) => self.postMessage({ type: 'progress', reqId: m.reqId, p, msg }));
      self.postMessage({ type: 'result', reqId: m.reqId, ...r }, { transfer: r.polylines.map((p) => p.buffer as ArrayBuffer) });
    } else if (m.type === 'run') {
      if (!pm) throw new Error('モデルが読み込まれていません');
      const r = generateLines(pm, m.view, m.opts, (p, msg) => self.postMessage({ type: 'progress', reqId: m.reqId, p, msg }));
      self.postMessage({ type: 'result', reqId: m.reqId, ...r }, { transfer: r.polylines.map((p) => p.buffer as ArrayBuffer) });
    }
  } catch (e) {
    self.postMessage({ type: 'error', reqId: m.reqId, message: (e as Error).message });
  }
};
