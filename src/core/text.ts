// Title text -> single-stroke polylines.
// Latin: Hershey Sans 1-stroke. Japanese: KanjiVG stroke centre lines.
// Same mix as ESP32Klipper tools/card/mkcard.py (Latin at 0.92 of the size,
// baseline at 0.2 of the size above the bottom of the line).

export type LatinFont = Record<string, [number, number[][]]>; // units 1000/em, y up
export type KanjiFont = Record<string, number[][]>; // 109 box * 4, y down

export interface TextResult {
  polylines: Float64Array[]; // mm, y up, line box [0,width] x [0,size]
  width: number;
  height: number;
  missing: string[];
}

// Glyphs KanjiVG does not have (109 box, y down)
const EXTRA: Record<string, number[][]> = {
  '「': [[78, 14, 46, 14, 46, 62]],
  '」': [[63, 47, 63, 95, 31, 95]],
  '『': [[80, 10, 42, 10, 42, 64, 52, 64, 52, 20, 80, 20, 80, 10]],
  '』': [[29, 45, 67, 45, 67, 99, 57, 99, 57, 55, 29, 55, 29, 45]],
  '（': [[66, 10, 52, 30, 48, 54, 52, 78, 66, 98]],
  '）': [[43, 10, 57, 30, 61, 54, 57, 78, 43, 98]],
  '【': [[76, 10, 46, 10, 46, 98, 76, 98], [46, 10, 54, 54, 46, 98]],
  '】': [[33, 10, 63, 10, 63, 98, 33, 98], [63, 10, 55, 54, 63, 98]],
  '〜': [[14, 58, 30, 46, 46, 52, 62, 60, 78, 54, 94, 44]],
  '・': [[52, 52, 57, 52, 57, 57, 52, 57, 52, 52]],
};

export function needsKanji(text: string): boolean {
  for (const ch of text) if (ch.codePointAt(0)! >= 0x80 && !(ch in EXTRA) && ch !== '　') return true;
  return false;
}

/** Several lines (\n); lines aligned inside the block; pitch = lineSpacing * size. */
export function textBlock(
  text: string,
  size: number,
  latin: LatinFont,
  kanji: KanjiFont | null,
  bold = 0,
  align: 'left' | 'center' | 'right' = 'center',
  lineSpacing = 1.4,
): TextResult {
  const rows = text.replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (rows.length && !rows[rows.length - 1]) rows.pop();
  while (rows.length && !rows[0]) rows.shift();
  const res = rows.map((r) => textPolylines(r, size, latin, kanji, bold));
  const width = Math.max(0, ...res.map((r) => r.width));
  const pitch = size * lineSpacing;
  const n = res.length;
  const polylines: Float64Array[] = [];
  res.forEach((r, i) => {
    const dx = align === 'left' ? 0 : align === 'right' ? width - r.width : (width - r.width) / 2;
    const dy = (n - 1 - i) * pitch;
    for (const pl of r.polylines) {
      const q = new Float64Array(pl.length);
      for (let k = 0; k < pl.length; k += 2) { q[k] = pl[k] + dx; q[k + 1] = pl[k + 1] + dy; }
      polylines.push(q);
    }
  });
  return { polylines, width, height: n ? (n - 1) * pitch + size : 0, missing: res.flatMap((r) => r.missing) };
}

export function textPolylines(
  text: string,
  size: number,
  latin: LatinFont,
  kanji: KanjiFont | null,
  bold = 0, // mm: each stroke also drawn around its centre at this radius
): TextResult {
  const out: number[][] = [];
  const missing: string[] = [];
  const ls = (size * 0.92) / 1000;
  const base = 0.2 * size;
  let x = 0;
  const addKvg = (strokes: number[][], scale: number) => {
    for (const s of strokes) {
      const pl: number[] = [];
      for (let i = 0; i < s.length; i += 2) pl.push(x + (s[i] / scale) * (size / 109), size - (s[i + 1] / scale) * (size / 109));
      out.push(pl);
    }
  };
  for (const raw of text) {
    let ch = raw;
    const code = ch.codePointAt(0)!;
    if (ch === '　') { x += size; continue; }
    if (code >= 0xff01 && code <= 0xff5e && !(kanji && ch in kanji) && !(ch in EXTRA)) {
      ch = String.fromCodePoint(code - 0xfee0); // full-width ASCII -> ASCII
    }
    if (ch.codePointAt(0)! < 0x80 || (latin[ch] && !(kanji && ch in kanji))) {
      const g = latin[ch];
      if (!g) { missing.push(raw); x += size * 0.5; continue; }
      for (const s of g[1]) {
        const pl: number[] = [];
        for (let i = 0; i < s.length; i += 2) pl.push(x + s[i] * ls, base + s[i + 1] * ls);
        out.push(pl);
      }
      x += g[0] * ls;
    } else if (ch in EXTRA) {
      addKvg(EXTRA[ch], 1);
      x += size;
    } else if (kanji && ch in kanji) {
      addKvg(kanji[ch], 4);
      x += size;
    } else {
      missing.push(raw);
      x += size;
    }
  }
  let polylines: Float64Array[] = out.filter((p) => p.length >= 4).map((p) => Float64Array.from(p));
  if (bold > 0) {
    const offs: [number, number][] = [];
    for (let k = 0; k < 6; k++) offs.push([bold * Math.cos((k * Math.PI) / 3), bold * Math.sin((k * Math.PI) / 3)]);
    const extra: Float64Array[] = [];
    for (const pl of polylines) {
      for (const [ox, oy] of offs) {
        const q = new Float64Array(pl.length);
        for (let i = 0; i < pl.length; i += 2) { q[i] = pl[i] + ox; q[i + 1] = pl[i + 1] + oy; }
        extra.push(q);
      }
    }
    polylines = polylines.concat(extra);
  }
  return { polylines, width: x, height: size, missing };
}
