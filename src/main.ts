import { Viewer3D } from './viewer3d';
import { Preview2D } from './preview2d';
import { loadModel } from './loaders';
import type { MeshData, LineOptions, ViewSpec } from './core/lines';
import {
  layoutPaths, generateGcode, computeStats, formatTime, toMachine,
  type Profile, type LayoutSettings, type LayoutResult,
} from './core/plot';
import { PRESETS, loadProfiles, saveProfiles, loadCurrentId, newId, normalizeProfile, profileFromPrinterCfg } from './core/profiles';
import { Moonraker } from './output/moonraker';
import { SerialStreamer } from './output/serial';
import { demoMesh } from './demo';
import { svgToPolylines } from './core/svg';
import { darknessMap, rgbaToGray, type GrayImage, type ImageOptions, type ImageMethod, type FillMode } from './core/image';
import { textBlock, needsKanji, type LatinFont, type KanjiFont } from './core/text';
import type { TitleBlock } from './core/plot';

// ------------------------------------------------------------------ title fonts (lazy)
let latinFont: LatinFont | null = null;
let kanjiFont: KanjiFont | null = null;
let fontLoading: Promise<void> | null = null;
let kanjiLoading: Promise<void> | null = null;
async function fetchJson(name: string) {
  const r = await fetch(`${import.meta.env.BASE_URL}fonts/${name}`);
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
}
/** Returns the title block, or null; starts loading fonts when needed. */
function currentTitle(): TitleBlock | null {
  const text = settings.titleText.trim();
  if (!text) return null;
  if (!latinFont) {
    fontLoading ??= fetchJson('hershey.json').then((f) => { latinFont = f; relayout(); })
      .catch((e) => log('フォントを読み込めません: ' + (e as Error).message));
    return null;
  }
  if (needsKanji(text) && !kanjiFont) {
    if (!kanjiLoading) {
      log('漢字フォント（KanjiVG）を読み込み中…');
      kanjiLoading = fetchJson('kanjivg.json').then((f) => { kanjiFont = f; log('漢字フォントを読み込みました'); relayout(); })
        .catch((e) => log('漢字フォントを読み込めません: ' + (e as Error).message));
    }
    return null;
  }
  const [pos, align] = settings.titlePlace.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right'];
  const r = textBlock(text, Math.max(0.5, settings.titleSize), latinFont, kanjiFont, Math.max(0, settings.titleBold), align, Math.max(0.8, settings.titleLineSpacing));
  titleMissing = r.missing;
  return {
    polylines: r.polylines, width: r.width, height: r.height,
    position: pos,
    align,
    gap: Math.max(0, settings.titleGap),
  };
}
let titleMissing: string[] = [];

// ------------------------------------------------------------------ settings

const DEFAULTS = {
  cadQuality: 1,
  view: 'iso',
  silhouette: true,
  creases: true,
  creaseAngle: 30,
  useBrepEdges: true,
  tangentEdges: false,
  boundary: true,
  contours: false,
  contourAxis: '2',
  contourStep: 2,
  hidden: true,
  resolution: 2048,
  hiddenTol: 2,
  fitMode: 'fit',
  scale: 1,
  margin: 3,
  rotate: 0,
  mirror: false,
  offsetX: 0,
  offsetY: 0,
  simplify: 0.02,
  minLength: 0.1,
  joinTol: 0.2,
  optimize: true,
  deleteAfter: false,
  titleText: '',
  titleSize: 5,
  titlePlace: 'bottom-center',
  titleGap: 2,
  titleLineSpacing: 1.4,
  wireframe: false,
  wireFlat: 1,
  titleBold: 0,
  // after stl2svg
  mode: 'lines',
  azimuth: 45,
  elevation: 35,
  contourCount: 0,
  wireReduce: 0,
  hiddenOutline: true,
  hiddenContour: true,
  hiddenWire: true,
  penWidth: 0.5,
  previewLine: '1',
  opLines: 60,
  opAmp: 3,
  opSmooth: 8,
  opMargin: 10,
  opInvert: false,
  // image input (stage 1)
  imgMethod: 'squiggle',
  imgLines: 70,
  imgAmp: 0.9,
  imgFreq: 1,
  imgBrightness: 0,
  imgContrast: 0,
  imgGamma: 1,
  imgInvert: false,
  imgBlur: 1,
  imgSkipWhite: false,
  imgWhite: 0.06,
  imgHatchLevels: 4,
  imgHatchAngle: 45,
  imgLevel: 0.5,
  imgSmooth: 2,
  imgMinSize: 3,
  imgOutline: true,
  imgFill: 'none',
  imgEdgeHigh: 0.3,
  imgEdgeLow: 0.12,
  imgPoints: 3000,
  imgRelax: 8,
  imgStippleMode: 'tsp',
  svgTol: 0.05,
};
type Settings = typeof DEFAULTS;
const SKEY = 'stl2gcd.settings.v1';
const settings: Settings = { ...DEFAULTS, ...safeJson(localStorage.getItem(SKEY)) };
if (settings.contourStep > 5) settings.contourStep = 5; // slice spacing is limited to 5 mm
function saveSettings() { localStorage.setItem(SKEY, JSON.stringify(settings)); }
function safeJson(s: string | null) { try { return s ? JSON.parse(s) : {}; } catch { return {}; } }

const VIEWS: Record<string, ViewSpec> = {
  top: { dir: [0, 0, -1], up: [0, 1, 0] },
  bottom: { dir: [0, 0, 1], up: [0, 1, 0] },
  front: { dir: [0, 1, 0], up: [0, 0, 1] },
  back: { dir: [0, -1, 0], up: [0, 0, 1] },
  right: { dir: [-1, 0, 0], up: [0, 0, 1] },
  left: { dir: [1, 0, 0], up: [0, 0, 1] },
  iso: { dir: [-1, 1, -1], up: [0, 0, 1] },
};
const VIEW_NAMES: Record<string, string> = { top: '上', bottom: '下', front: '前', back: '後', right: '右', left: '左', iso: '等角', oblique: '斜め', angle: '角度指定', camera: '3Dビュー' };
// stl2svg-style angles (Z up): azimuth 0 = from the front (-Y), + turns the camera towards +X
function viewFromAngles(az: number, el: number): ViewSpec {
  const a = (az * Math.PI) / 180, e = (Math.max(-90, Math.min(90, el)) * Math.PI) / 180;
  const cam = [Math.sin(a) * Math.cos(e), -Math.cos(a) * Math.cos(e), Math.sin(e)];
  return { dir: [-cam[0], -cam[1], -cam[2]], up: [-Math.sin(a) * Math.sin(e), Math.cos(a) * Math.sin(e), Math.cos(e)] };
}
function anglesFromView(v: ViewSpec): [number, number] {
  const L = Math.hypot(...v.dir) || 1;
  const cx = -v.dir[0] / L, cy = -v.dir[1] / L, cz = -v.dir[2] / L;
  const el = (Math.asin(Math.max(-1, Math.min(1, cz))) * 180) / Math.PI;
  // straight down / up: take the azimuth from the up vector
  const az = Math.hypot(cx, cy) < 1e-6 ? Math.atan2(-v.up[0], v.up[1]) * Math.sign(cz || 1) : Math.atan2(cx, -cy);
  return [Math.round((az * 180) / Math.PI), Math.round(el)];
}
VIEWS.oblique = viewFromAngles(-35, 20);

let profiles: Profile[] = loadProfiles();
let profile: Profile = profiles.find((p) => p.id === loadCurrentId()) ?? profiles[0];

// ------------------------------------------------------------------ state

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = new Viewer3D($('view3d'));
const preview = new Preview2D($<HTMLCanvasElement>('canvas2d'));
preview.penWidth = settings.penWidth;
preview.lineMode = settings.previewLine;
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

let mesh: MeshData | null = null;
let sourceName = '';
let lastFile: File | null = null;
/** what is being drawn: a 3D model or a raster image */
let source: 'model' | 'image' | 'svg' = 'model';
let svgText = '';
let gray: GrayImage | null = null;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
let lines: { polylines: Float64Array[]; counts: Record<string, number> } | null = null;
let lay: LayoutResult | null = null;
let gcode = '';
let reqId = 0;
let userNamed = false;

// ------------------------------------------------------------------ log / busy

function log(s: string) {
  const el = $('log');
  const t = new Date().toLocaleTimeString();
  el.textContent += `[${t}] ${s}\n`;
  el.scrollTop = el.scrollHeight;
  const last = $('lastLog');
  last.textContent = s;
  last.title = s;
  last.classList.toggle('err', /エラー|できません|失敗|タイムアウト|切れ|Error|error/.test(s));
}
let busyTimer = 0;
function busy(msg: string | null) {
  // show the overlay only for slow jobs, so dragging a slider does not flicker
  clearTimeout(busyTimer);
  if (msg === null) { $('busy').hidden = true; return; }
  $('busyMsg').textContent = msg;
  if ($('busy').hidden) busyTimer = window.setTimeout(() => { $('busy').hidden = false; }, sliding ? 1500 : 300);
}
function warn(msg: string) {
  const w = $('warn');
  w.hidden = !msg;
  w.textContent = msg;
}

// ------------------------------------------------------------------ model

async function openFile(file: File) {
  if (/\.svg$/i.test(file.name) || file.type === 'image/svg+xml') return openSvg(file);
  if (IMAGE_RE.test(file.name) || file.type.startsWith('image/')) return openImage(file);
  lastFile = file;
  busy(`${file.name} を読み込み中…`);
  try {
    const m = await loadModel(file, Number(settings.cadQuality));
    setMesh(m, file.name);
  } catch (e) {
    busy(null);
    log('読み込みエラー: ' + (e as Error).message);
    alert((e as Error).message);
  }
}

// ------------------------------------------------------------------ image input

const IMG_MAX = 600; // the picture is reduced to at most this many pixels per side
async function openImage(file: File) {
  busy(`${file.name} を読み込み中…`);
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, IMG_MAX / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, w, h);
    gray = rgbaToGray(ctx.getImageData(0, 0, w, h).data, w, h);
    sourceName = file.name;
    if (!userNamed) ($('outName') as HTMLInputElement).value = safeName(file.name.replace(/\.[^.]+$/, '')) + '.gcode';
    $('modelInfo').textContent = `${file.name}\n画像 ${bmp.width} × ${bmp.height} px（${w} × ${h} px に縮めて使います）`;
    log(`${file.name}: 画像 ${bmp.width} × ${bmp.height} px`);
    bmp.close();
    setSource('image');
    worker.postMessage({ type: 'image', image: gray });
    drawImageView();
    runLines();
  } catch (e) {
    busy(null);
    log('読み込みエラー: ' + (e as Error).message);
    alert('画像を読み込めません: ' + (e as Error).message);
  }
}

function imageOptions(): ImageOptions {
  const s = settings;
  return {
    method: s.imgMethod as ImageMethod, lines: s.imgLines, amplitude: s.imgAmp, frequency: s.imgFreq,
    brightness: s.imgBrightness, contrast: s.imgContrast, gamma: s.imgGamma, invert: s.imgInvert, blur: s.imgBlur,
    skipWhite: s.imgSkipWhite, whiteLevel: s.imgWhite, hatchLevels: s.imgHatchLevels, hatchAngle: s.imgHatchAngle,
    level: s.imgLevel, smooth: s.imgSmooth, minSize: s.imgMinSize, outline: s.imgOutline, fill: s.imgFill as FillMode,
    edgeHigh: s.imgEdgeHigh, edgeLow: s.imgEdgeLow, points: s.imgPoints, relax: s.imgRelax,
    stippleMode: s.imgStippleMode === 'dots' ? 'dots' : 'tsp',
  };
}

/** Shows the picture as the line generator sees it (after brightness, contrast, blur...). */
function drawImageView() {
  if (!gray) return;
  const cv = $<HTMLCanvasElement>('imgCanvas');
  cv.width = gray.w;
  cv.height = gray.h;
  const d = darknessMap(gray, imageOptions());
  const id = new ImageData(gray.w, gray.h);
  for (let i = 0; i < d.length; i++) {
    const g = Math.round((1 - d[i]) * 255);
    id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = g;
    id.data[i * 4 + 3] = 255;
  }
  cv.getContext('2d')!.putImageData(id, 0, 0);
}

// ------------------------------------------------------------------ SVG input

async function openSvg(file: File) {
  try {
    svgText = await file.text();
    sourceName = file.name;
    if (!userNamed) ($('outName') as HTMLInputElement).value = safeName(file.name.replace(/\.[^.]+$/, '')) + '.gcode';
    setSource('svg');
    log(`${file.name}: SVG を読み込みました`);
    // show the artwork itself
    const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
    const im = new Image();
    im.onload = () => {
      const cv = $<HTMLCanvasElement>('imgCanvas');
      const k = Math.min(4, 1200 / Math.max(im.naturalWidth || 300, im.naturalHeight || 300));
      cv.width = Math.max(1, Math.round((im.naturalWidth || 300) * k));
      cv.height = Math.max(1, Math.round((im.naturalHeight || 300) * k));
      const ctx = cv.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(im, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
    };
    im.src = url;
    runSvg();
  } catch (e) {
    log('読み込みエラー: ' + (e as Error).message);
    alert('SVG を読み込めません: ' + (e as Error).message);
  }
}

function runSvg() {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('SVG の書式が正しくありません');
  const r = svgToPolylines(doc, Math.max(0.005, settings.svgTol));
  $('modelInfo').textContent = `${sourceName}\nSVG ${r.width.toFixed(1)} × ${r.height.toFixed(1)} mm　図形 ${r.shapes}　線 ${r.polylines.length}`;
  const counts = { silhouette: 0, crease: 0, boundary: 0, wire: 0, contour: r.polylines.length, segments: 0 };
  lines = { polylines: r.polylines, counts };
  relayout();
}

function setSource(s: 'model' | 'image' | 'svg') {
  source = s;
  document.body.classList.toggle('img-mode', s === 'image');
  document.body.classList.toggle('svg-mode', s === 'svg');
  $('srcTitle').textContent = s === 'image' ? '元画像' : s === 'svg' ? 'SVG' : '3D モデル';
  $('srcHint').textContent = s === 'image' ? '線を作るときの見え方（明るさ・コントラスト・ぼかし適用後）' : s === 'svg' ? '図形の輪郭をそのまま線にします（「倍率を指定」で 1 = 実寸）' : 'ドラッグで回転（離すとその向きで描き直します）・ホイールで拡大';
  if (s === 'model') window.dispatchEvent(new Event('resize'));
}

function setMesh(m: MeshData, name: string) {
  setSource('model');
  mesh = m;
  sourceName = name;
  if (!userNamed) ($('outName') as HTMLInputElement).value = safeName(name.replace(/\.[^.]+$/, '')) + '.gcode';
  viewer.setMesh(m);
  const v = settings.view === 'camera' ? VIEWS.iso : currentView();
  viewer.setView(v.dir, v.up, false);
  busy('メッシュを解析中…');
  worker.postMessage({ type: 'mesh', mesh: m });
}

function safeName(s: string) {
  const n = s.normalize('NFKC').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  return n || 'plot';
}

worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'meshReady') {
    const sz = (m.bboxMax as number[]).map((v: number, i: number) => (v - m.bboxMin[i]).toFixed(2));
    $('modelInfo').textContent = `${sourceName}\n三角形 ${m.triCount.toLocaleString()}　大きさ ${sz[0]} × ${sz[1]} × ${sz[2]} mm${mesh?.faceIds ? '\nCAD の面情報あり（STEP/IGES）' : ''}`;
    log(`${sourceName}: 三角形 ${m.triCount}, 辺 ${m.edgeCount}`);
    runLines();
  } else if (m.type === 'progress') {
    if (m.reqId === reqId) busy(`${m.msg}… ${Math.round(m.p * 100)}%`);
  } else if (m.type === 'result') {
    linesDone();
    if (m.reqId !== reqId) return;
    if (!inflight) busy(null);
    lines = { polylines: m.polylines, counts: m.counts };
    if (m.info) log(m.info);
    relayout();
  } else if (m.type === 'error') {
    if (m.reqId !== undefined) linesDone();
    busy(null);
    log('エラー: ' + m.message);
    warn(m.message);
  }
};

function currentView(): ViewSpec {
  if (settings.view === 'camera') return viewer.getView();
  if (settings.view === 'angle') return viewFromAngles(settings.azimuth, settings.elevation);
  return VIEWS[settings.view] ?? VIEWS.iso;
}

function lineOptions(): LineOptions {
  const s = settings;
  return {
    silhouette: s.silhouette, creases: s.creases, creaseAngle: s.creaseAngle,
    useBrepEdges: s.useBrepEdges, tangentEdges: s.tangentEdges, boundary: s.boundary,
    wireframe: s.wireframe, wireFlat: s.wireFlat,
    contours: s.contours, contourAxes: String(s.contourAxis).split('').map(Number) as (0 | 1 | 2)[], contourStep: Math.min(5, s.contourStep),
    hidden: s.hidden, resolution: Number(s.resolution), hiddenTol: s.hiddenTol,
    contourCount: s.contourCount, wireReduce: s.wireReduce,
    hiddenOutline: s.hiddenOutline, hiddenContour: s.hiddenContour, hiddenWire: s.hiddenWire,
    mode: s.mode === 'opart' ? 'opart' : 'lines',
    opart: { lines: s.opLines, amplitude: s.opAmp, smooth: s.opSmooth, invert: s.opInvert, margin: s.opMargin },
  };
}

let linesTimer = 0;
let inflight = false, rerun = false;
/** true while a slider is being dragged: draw with a coarse depth buffer for speed */
let sliding = false;
function runLines(delay = 0) {
  if (source === 'svg') { try { runSvg(); } catch (e) { warn((e as Error).message); } return; }
  if (source === 'model' ? !mesh : !gray) return;
  clearTimeout(linesTimer);
  linesTimer = window.setTimeout(() => {
    // one job at a time; while busy only remember that the newest settings must run next
    if (inflight) { rerun = true; return; }
    inflight = true;
    rerun = false;
    reqId++;
    busy('線を生成中…');
    if (source === 'image') {
      worker.postMessage({ type: 'runImage', reqId, opts: imageOptions() });
      return;
    }
    const opts = lineOptions();
    if (sliding) opts.resolution = Math.min(opts.resolution, 768);
    worker.postMessage({ type: 'run', reqId, view: currentView(), opts });
  }, delay);
}
function linesDone() {
  inflight = false;
  if (rerun) runLines(0);
}

// ------------------------------------------------------------------ layout / gcode

function layoutSettings(): LayoutSettings {
  const s = settings;
  return {
    fitMode: s.fitMode as 'fit' | 'scale', scale: s.scale, margin: s.margin,
    rotate: Number(s.rotate) as 0 | 90 | 180 | 270, mirror: s.mirror,
    offsetX: s.offsetX, offsetY: s.offsetY, simplify: s.simplify, minLength: s.minLength,
    joinTol: s.joinTol, optimize: s.optimize,
    title: currentTitle(),
  };
}

function relayout() {
  if (!lines) { preview.set(profile, [], 0); return; }
  titleMissing = [];
  const ls = layoutSettings();
  lay = layoutPaths(lines.polylines, profile, ls);
  const c = lines.counts;
  const viewName = VIEW_NAMES[settings.view] ?? settings.view;
  gcode = generateGcode(lay.paths, profile, ls.joinTol, {
    source: sourceName,
    comments: [
      source === 'svg'
        ? `svg: ${lines.polylines.length} paths`
        : source === 'image'
        ? `image: ${settings.imgMethod}, ${settings.imgLines} lines`
        : `view: ${viewName}${settings.hidden ? ', hidden lines removed' : ''}; silhouette ${c.silhouette}, crease ${c.crease}, boundary ${c.boundary}, wire ${c.wire}, contour ${c.contour}`,
      `scale ${lay.scale.toFixed(4)} mm/unit`,
      ...(ls.title ? [`title: ${settings.titleText.trim().replace(/\s*\n\s*/g, ' / ')}`] : []),
    ],
  });
  preview.set(profile, lay.paths, ls.joinTol);
  const st = computeStats(lay.paths, profile, ls.joinTol);
  const b = lay.bbox;
  const sizeTxt = lay.paths.length ? `　大きさ ${(b[2] - b[0]).toFixed(1)} × ${(b[3] - b[1]).toFixed(1)} mm` : '';
  $('stats').textContent = `線 ${st.paths} 本　描画 ${(st.drawLen / 1000).toFixed(2)} m　移動 ${(st.travelLen / 1000).toFixed(2)} m　ペン上下 ${st.penLifts} 回　予想 ${formatTime(st.seconds)}　倍率 ${lay.scale.toFixed(3)}${sizeTxt}　${gcode.split('\n').length.toLocaleString()} 行`;
  const warns: string[] = [];
  if (!lay.paths.length) warns.push('描く線がありません（線の種類・視点を確認してください）');
  if (titleMissing.length) warns.push(`タイトルに描けない文字があります: ${[...new Set(titleMissing)].join(' ')}`);
  if (ls.title && lay.titleScale < 0.999) warns.push(`タイトルが幅に収まらないので ${(settings.titleSize * lay.titleScale).toFixed(1)} mm に縮めました`);
  if (lay.clipped) warns.push('描画範囲からはみ出した部分を切り取りました（倍率・位置を確認してください）');
  warn(warns.join('　'));
}

// ------------------------------------------------------------------ bindings

function coerce(def: unknown, el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): unknown {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked;
  if (typeof def === 'number') {
    let v = parseFloat(el.value);
    if (!Number.isFinite(v)) return def;
    if (el instanceof HTMLInputElement && el.max !== '' && v > Number(el.max)) v = Number(el.max);
    return v;
  }
  return el.value;
}

function setInput(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, v: unknown) {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!v;
  else el.value = String(v ?? '');
  syncSlider(el);
}

function updateShows() {
  document.querySelectorAll<HTMLElement>('[data-show]').forEach((el) => {
    const [k, v] = el.dataset.show!.split('=');
    el.style.display = v.split('|').includes(String((settings as Record<string, unknown>)[k])) ? '' : 'none';
  });
  document.querySelectorAll<HTMLElement>('[data-show-p]').forEach((el) => {
    const m = el.dataset.showP!.match(/^(\w+)(!?=)(.*)$/)!;
    const val = String((profile as unknown as Record<string, unknown>)[m[1]]);
    el.style.display = (m[2] === '=' ? val === m[3] : val !== m[3]) ? '' : 'none';
  });
  document.querySelectorAll<HTMLButtonElement>('#views button').forEach((b) => b.classList.toggle('on', b.dataset.view === settings.view));
}

// ------------------------------------------------------------------ sliders
// Every numeric setting gets a slider next to its number box; dragging redraws live.
const sliderOf = new WeakMap<HTMLElement, HTMLInputElement>();
function addSlider(num: HTMLInputElement, onLive: () => void) {
  const [lo, hi] = (num.dataset.range ?? `${num.min || 0},${num.max || 100}`).split(',').map(Number);
  const r = document.createElement('input');
  r.type = 'range';
  r.min = String(lo);
  r.max = String(hi);
  r.step = num.step || 'any';
  r.title = num.title;
  const wrap = document.createElement('span');
  wrap.className = 'slider';
  num.replaceWith(wrap);
  wrap.append(r, num);
  sliderOf.set(num, r);
  r.value = num.value;
  r.addEventListener('pointerdown', () => { sliding = true; });
  r.addEventListener('input', () => {
    num.value = r.value;
    onLive();
  });
  r.addEventListener('change', () => {
    // released: draw once more at full quality
    sliding = false;
    onLive();
  });
  num.addEventListener('input', () => { r.value = num.value; });
}
function syncSlider(el: HTMLElement) {
  const r = sliderOf.get(el);
  if (r) r.value = (el as HTMLInputElement).value;
}
document.querySelectorAll<HTMLInputElement>('input[type=number][data-range], input[type=number][data-s][max]').forEach((el) => {
  addSlider(el, () => el.dispatchEvent(new Event('input')));
});
for (const id of ['azimuth', 'elevation']) addSlider($<HTMLInputElement>(id), () => $(id).dispatchEvent(new Event('change')));

document.querySelectorAll<HTMLInputElement>('[data-s]').forEach((el) => {
  const key = el.dataset.s as keyof Settings;
  setInput(el, settings[key]);
  el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
    (settings as Record<string, unknown>)[key] = coerce(DEFAULTS[key], el);
    if (el.type === 'number' && el.value !== '' && Number(el.value) !== settings[key]) setInput(el, settings[key]);
    saveSettings();
    updateShows();
    const stage = el.dataset.stage;
    if (stage === 'lines') runLines(sliding ? 30 : 150);
    else if (stage === 'image') { drawImageView(); runLines(sliding ? 30 : 150); }
    else if (stage === 'layout') relayout();
    else if (stage === 'preview') { preview.penWidth = settings.penWidth; preview.lineMode = settings.previewLine; preview.draw(); }
    else if (stage === 'reload' && lastFile && /\.(step|stp|iges|igs|brep)$/i.test(lastFile.name)) openFile(lastFile);
  });
});

function fillProfileForm() {
  const sel = $<HTMLSelectElement>('profileSel');
  sel.innerHTML = '';
  for (const p of profiles) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = profile.id;
  document.querySelectorAll<HTMLInputElement>('[data-p]').forEach((el) => {
    setInput(el, (profile as unknown as Record<string, unknown>)[el.dataset.p!]);
  });
  updateShows();
}

function persistProfiles() {
  saveProfiles(profiles, profile.id);
}

document.querySelectorAll<HTMLInputElement>('[data-p]').forEach((el) => {
  const key = el.dataset.p as keyof Profile;
  el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
    (profile as unknown as Record<string, unknown>)[key] = coerce(PRESETS[0][key], el);
    persistProfiles();
    if (key === 'name') {
      const o = $<HTMLSelectElement>('profileSel').selectedOptions[0];
      if (o) o.textContent = profile.name;
    }
    updateShows();
    if (key !== 'host' && key !== 'baud' && key !== 'connection' && key !== 'name') relayout();
  });
});

$<HTMLSelectElement>('profileSel').addEventListener('change', (e) => {
  profile = profiles.find((p) => p.id === (e.target as HTMLSelectElement).value) ?? profiles[0];
  persistProfiles();
  fillProfileForm();
  relayout();
});
$('pNew').onclick = () => {
  const p = { ...profile, id: newId(), name: profile.name + ' のコピー' };
  profiles.push(p);
  profile = p;
  persistProfiles();
  fillProfileForm();
};
$('pDel').onclick = () => {
  if (profiles.length <= 1) return alert('最後の 1 つは削除できません');
  if (!confirm(`「${profile.name}」を削除しますか？`)) return;
  profiles = profiles.filter((p) => p !== profile);
  profile = profiles[0];
  persistProfiles();
  fillProfileForm();
  relayout();
};
$('pReset').onclick = () => {
  if (!confirm('機種の一覧を初期値（pochitron2 / Fraxinus0pen / 汎用 GRBL）に戻しますか？')) return;
  profiles = PRESETS.map((p) => ({ ...p }));
  profile = profiles[0];
  persistProfiles();
  fillProfileForm();
  relayout();
};
$('pExport').onclick = () => download(`${safeName(profile.name)}.plotter.json`, JSON.stringify(profile, null, 2), 'application/json');
$('pImport').onclick = () => $<HTMLInputElement>('profFile').click();
$<HTMLInputElement>('profFile').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    const p = normalizeProfile({ ...JSON.parse(await f.text()), id: newId() });
    profiles.push(p);
    profile = p;
    persistProfiles();
    fillProfileForm();
    relayout();
    log(`機種「${p.name}」を読み込みました`);
  } catch (err) {
    alert('読み込めません: ' + (err as Error).message);
  }
  (e.target as HTMLInputElement).value = '';
};
$('pCfg').onclick = () => $<HTMLInputElement>('cfgFile').click();
$<HTMLInputElement>('cfgFile').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  const part = profileFromPrinterCfg(await f.text(), f.name.replace(/\.cfg$/i, ''));
  const p = normalizeProfile({ ...profile, ...part, id: newId() });
  profiles.push(p);
  profile = p;
  persistProfiles();
  fillProfileForm();
  relayout();
  log(`printer.cfg から: ${p.width} × ${p.height} mm（原点 ${p.originX}, ${p.originY}）ペン下げ ${p.penDown} / 上げ ${p.penUp}`);
  (e.target as HTMLInputElement).value = '';
};

// views
document.querySelectorAll<HTMLButtonElement>('#views button').forEach((b) => {
  b.onclick = () => {
    settings.view = b.dataset.view!;
    saveSettings();
    updateShows();
    if (settings.view !== 'camera') {
      const v = VIEWS[settings.view];
      viewer.setView(v.dir, v.up);
    }
    showAngles();
    runLines();
  };
});
function showAngles() {
  const [az, el] = anglesFromView(currentView());
  $<HTMLInputElement>('azimuth').value = String(az);
  $<HTMLInputElement>('elevation').value = String(el);
  syncSlider($('azimuth'));
  syncSlider($('elevation'));
}
for (const id of ['azimuth', 'elevation']) {
  $<HTMLInputElement>(id).addEventListener('change', () => {
    const az = Number($<HTMLInputElement>('azimuth').value) || 0, el = Number($<HTMLInputElement>('elevation').value) || 0;
    settings.azimuth = Math.max(-180, Math.min(180, az));
    settings.elevation = Math.max(-90, Math.min(90, el));
    settings.view = 'angle';
    saveSettings();
    updateShows();
    const v = currentView();
    viewer.setView(v.dir, v.up, !sliding);
    runLines(sliding ? 30 : 0);
  });
}
// Rotating the 3D view with the mouse switches to "3Dビュー" and redraws
viewer.onViewChanged = () => {
  if (settings.view !== 'camera') {
    settings.view = 'camera';
    saveSettings();
    updateShows();
  }
  showAngles();
  runLines(100);
};

// file input / drop
const drop = $('drop');
$<HTMLInputElement>('file').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) openFile(f);
  (e.target as HTMLInputElement).value = '';
};
for (const el of [drop, document.body]) {
  el.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  el.addEventListener('dragleave', () => drop.classList.remove('over'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    const f = e.dataTransfer?.files?.[0];
    if (f) openFile(f);
  });
}
$<HTMLInputElement>('outName').addEventListener('input', () => { userNamed = true; });

// ------------------------------------------------------------------ simulation

const sim = $<HTMLInputElement>('sim');
sim.oninput = () => { preview.progress = Number(sim.value) / 1000; preview.draw(); stopPlay(); };
let playing = 0;
function stopPlay() { if (playing) cancelAnimationFrame(playing); playing = 0; $('play').textContent = '▶'; }
$('play').onclick = () => {
  if (playing) return stopPlay();
  const st = lay ? computeStats(lay.paths, profile, settings.joinTol) : null;
  const dur = Math.min(30, Math.max(4, (st?.seconds ?? 10) / 20)) * 1000;
  let p0 = preview.progress >= 1 ? 0 : preview.progress;
  const t0 = performance.now() - p0 * dur;
  $('play').textContent = '❚❚';
  const step = () => {
    const p = Math.min(1, (performance.now() - t0) / dur);
    preview.progress = p;
    sim.value = String(Math.round(p * 1000));
    preview.draw();
    if (p < 1) playing = requestAnimationFrame(step);
    else stopPlay();
  };
  playing = requestAnimationFrame(step);
};
$<HTMLInputElement>('showTravel').onchange = (e) => { preview.showTravel = (e.target as HTMLInputElement).checked; preview.draw(); };

// ------------------------------------------------------------------ output: file

function download(name: string, text: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function outName() {
  let n = ($('outName') as HTMLInputElement).value.trim() || 'plot.gcode';
  if (!/\.(gcode|gco|g|nc)$/i.test(n)) n += '.gcode';
  return n;
}
function needGcode(): boolean {
  if (!gcode || !lay?.paths.length) { alert('先にモデルを読み込んで線を生成してください'); return false; }
  return true;
}
$('download').onclick = () => { if (needGcode()) download(outName(), gcode); };
$('copyG').onclick = async () => { if (needGcode()) { await navigator.clipboard.writeText(gcode); log('G-code をコピーしました'); } };
$('showG').onclick = () => {
  if (!needGcode()) return;
  const lines = gcode.split('\n');
  ($('gText') as HTMLTextAreaElement).value = lines.length > 20000 ? lines.slice(0, 20000).join('\n') + `\n; …（残り ${lines.length - 20000} 行）` : gcode;
  ($('gDialog') as HTMLDialogElement).showModal();
};
$('gClose').onclick = () => ($('gDialog') as HTMLDialogElement).close();

// ------------------------------------------------------------------ output: Moonraker

const mr = () => new Moonraker(profile.host);
let pollTimer = 0, pollFails = 0;
function startPolling() {
  clearInterval(pollTimer);
  pollFails = 0;
  pollTimer = window.setInterval(async () => {
    if (profile.connection !== 'moonraker') return clearInterval(pollTimer);
    try {
      const s = await mr().status();
      pollFails = 0;
      const pos = s.position ? `　X ${s.position[0].toFixed(1)} Y ${s.position[1].toFixed(1)}` : '';
      $('pstatus').textContent = `状態 ${stateJa(s.state)}　${s.filename}　${(s.progress * 100).toFixed(1)}%${pos}${s.message ? '\n' + s.message : ''}${pendingDelete ? '\n描き終わったら ' + pendingDelete.name + ' を削除します' : ''}`;
      showJobCtl(s.state === 'printing' || s.state === 'paused');
      checkPendingDelete(s.state, s.filename);
    } catch (e) {
      if (++pollFails >= 3) {
        clearInterval(pollTimer);
        showJobCtl(false);
        $('pstatus').textContent = '接続が切れました: ' + (e as Error).message;
      }
    }
  }, 1500);
}
// Delete the uploaded file only after the plot has run to the end ("complete").
// Klipper switches to "printing" before /printer/print/start returns, so the
// first "complete" seen afterwards belongs to this job.
let pendingDelete: { host: string; name: string } | null = null;
async function checkPendingDelete(state: string, filename: string) {
  const job = pendingDelete;
  if (!job || job.host !== profile.host) return;
  if (filename && filename.replace(/^gcodes\//, '') !== job.name) return;
  if (state === 'complete') {
    pendingDelete = null;
    try {
      await new Moonraker(job.host).deleteFile(job.name);
      log(`描き終わったので ${job.name} を転送先から削除しました`);
    } catch (e) {
      log(`${job.name} の削除に失敗: ${(e as Error).message}`);
    }
  } else if (state === 'cancelled' || state === 'error') {
    pendingDelete = null;
    log(`最後まで描けなかったので ${job.name} は削除しません（${stateJa(state)}）`);
  }
}
function stateJa(s: string) {
  return ({ standby: '待機', printing: '描画中', paused: '一時停止', complete: '完了', cancelled: '中止', error: 'エラー', ready: '準備完了', shutdown: 'シャットダウン', startup: '起動中' } as Record<string, string>)[s] ?? s;
}
async function guard(label: string, fn: () => Promise<unknown>) {
  try {
    const r = await fn();
    log(`${label}: OK`);
    return r;
  } catch (e) {
    log(`${label}: ${(e as Error).message}`);
    return undefined;
  }
}
$('mTest').onclick = async () => {
  const st = $('pstatus');
  st.textContent = `${mr().base || '(アドレス未入力)'} に接続中…`;
  try {
    const i = await mr().info();
    log(`接続 OK: ${i?.hostname ?? ''} 状態 ${i?.state ?? '?'} ${i?.software_version ?? ''}`);
    st.textContent = `接続しました: ${i?.hostname ?? mr().base}（${i?.state ?? '?'}）`;
    startPolling();
  } catch (e) {
    log('接続: ' + (e as Error).message);
    st.textContent = (e as Error).message;
  }
};
$('mUpload').onclick = () => needGcode() && guard(`送信 ${outName()}`, async () => {
  await mr().upload(outName(), gcode, false);
  startPolling();
});
function showJobCtl(on: boolean) { $('jobCtl').hidden = !on; }
const moonrakerPrint = () => guard(`送信して描画 ${outName()}`, async () => {
  const m = mr();
  const name = outName();
  pendingDelete = null;
  await m.upload(name, gcode, false);
  await m.start(name);
  if (settings.deleteAfter) pendingDelete = { host: profile.host, name };
  showJobCtl(true);
  startPolling();
});

// ------------------------------------------------------------------ output: serial

const serial = new SerialStreamer();
serial.onLog = log;
serial.onProgress = (d, t) => { $('pstatus').textContent = `シリアル送信 ${d} / ${t} 行（${((d / t) * 100).toFixed(1)}%）`; };
async function serialConnect() {
  if (!SerialStreamer.supported()) { alert('このブラウザは Web Serial に対応していません（Chrome / Edge を使ってください）'); return false; }
  try {
    await serial.connect(profile.baud);
    $('sConnect').textContent = '切断';
    return true;
  } catch (e) {
    log('シリアル: ' + (e as Error).message);
    return false;
  }
}
$('sConnect').onclick = async () => {
  if (serial.connected) { await serial.disconnect(); $('sConnect').textContent = '接続'; return; }
  await serialConnect();
};
async function serialPrint() {
  if (!serial.connected && !(await serialConnect())) return;
  if (serial.running) return log('送信中です');
  showJobCtl(true);
  try { await serial.stream(gcode); log('シリアル送信が終わりました'); } catch (e) { log('シリアル: ' + (e as Error).message); }
  finally { showJobCtl(false); }
}
$('printBtn').onclick = () => {
  if (!needGcode()) return;
  if (profile.connection === 'moonraker') moonrakerPrint();
  else if (profile.connection === 'serial') serialPrint();
};

// ------------------------------------------------------------------ machine controls (both)

async function sendScript(g: string, label: string) {
  if (profile.connection === 'moonraker') return guard(label, () => mr().script(g));
  if (profile.connection === 'serial') {
    if (!serial.connected) return log('シリアル未接続');
    if (serial.running) return log('送信中は使えません');
    for (const l of g.split('\n').map((s) => s.trim()).filter(Boolean)) log(`> ${l} → ${await serial.sendLine(l)}`);
  }
}
const penLines = (t: string) => t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join('\n');
$('cHome').onclick = () => sendScript('G28', '原点復帰');
$('cPenUp').onclick = () => sendScript(penLines(profile.penUp), 'ペン上げ');
$('cPenDown').onclick = () => sendScript(penLines(profile.penDown), 'ペン下げ');
$('cMotorOff').onclick = () => sendScript('M18', 'モータ OFF');
$('cFrame').onclick = () => {
  if (!lay?.paths.length) return alert('先に線を生成してください');
  const [x0, y0, x1, y1] = lay.bbox;
  const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]].map(([x, y]) => toMachine(profile, x, y));
  const g = [penLines(profile.penUp), 'G90', ...pts.map(([x, y]) => `G0 X${x.toFixed(2)} Y${y.toFixed(2)} F${profile.travelSpeed}`)].join('\n');
  sendScript(g, '範囲をなぞる');
};
$('cPause').onclick = () => profile.connection === 'serial' ? (serial.pause(), log('一時停止')) : guard('一時停止', () => mr().pause());
$('cResume').onclick = () => profile.connection === 'serial' ? (serial.resume(), log('再開')) : guard('再開', () => mr().resume());
$('cCancel').onclick = () => profile.connection === 'serial' ? (serial.stop(), log('中止')) : guard('中止', () => mr().cancel());
$('cEstop').onclick = async () => {
  if (profile.connection === 'serial') {
    serial.stop();
    try { await (serial as unknown as { writeRaw(s: string): Promise<void> }).writeRaw('\x18M112\n'); } catch { /* */ }
    log('非常停止を送りました');
  } else guard('非常停止 (M112)', () => mr().emergencyStop());
};
$('cmdSend').onclick = () => {
  const el = $<HTMLInputElement>('cmdLine');
  if (el.value.trim()) sendScript(el.value.trim(), el.value.trim());
};
$<HTMLInputElement>('cmdLine').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('cmdSend').click(); });

// ------------------------------------------------------------------ start

// collapsible sections: remember which are open
const SECKEY = 'stl2gcd.sections.v1';
const secState: Record<string, boolean> = safeJson(localStorage.getItem(SECKEY));
const secs = [...document.querySelectorAll<HTMLDetailsElement>('details[data-sec]')];
for (const d of secs) {
  const k = d.dataset.sec!;
  if (k in secState) d.open = secState[k];
  d.addEventListener('toggle', () => {
    secState[k] = d.open;
    localStorage.setItem(SECKEY, JSON.stringify(secState));
  });
}
$('openAll').onclick = () => secs.forEach((d) => (d.open = true));
$('closeAll').onclick = () => secs.forEach((d) => (d.open = d.dataset.sec === 'model' || d.dataset.sec === 'output'));

fillProfileForm();
updateShows();
showAngles();
relayout();
setMesh(demoMesh(), 'サンプル（デモ形状）');
log('STL / STEP ファイルをドロップしてください（今はデモ形状を表示しています）');


// ------------------------------------------------------------------ install (PWA)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((e) => log('Service Worker: ' + (e as Error).message));
}
let installEvent: (Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }) | null = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e as typeof installEvent;
  $('installApp').hidden = false;
});
window.addEventListener('appinstalled', () => {
  $('installApp').hidden = true;
  log('アプリとしてインストールしました');
});
$('installApp').onclick = async () => {
  if (!installEvent) return;
  await installEvent.prompt();
  const r = await installEvent.userChoice;
  if (r.outcome === 'accepted') $('installApp').hidden = true;
  installEvent = null;
};
// files opened with the installed app (Finder "このアプリで開く")
const lq = (window as unknown as { launchQueue?: { setConsumer(cb: (p: { files: FileSystemFileHandle[] }) => void): void } }).launchQueue;
lq?.setConsumer(async (params) => {
  const h = params.files?.[0];
  if (h) openFile(await h.getFile());
});

// version (package.json "version": MAJOR.MINOR.PATCH, PATCH = bug fixes)
$('appVersion').textContent = 'v' + __APP_VERSION__;
document.title = `stl2gcd v${__APP_VERSION__}`;
