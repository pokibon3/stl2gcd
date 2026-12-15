import type { Profile } from './plot';

// Header and footer of the pochitron2 G-code files (gcodes/card_opt.gcode style)
export const POCHITRON_START = `G28
G90 ;Absolute programming
G21 ;Programming in millimeters (mm)
M5
M03 S1 ;Activate laser and set power to 0 (CUSTOM)
M5`;
export const POCHITRON_END = `M5
M02`;

const base = {
  originX: 0,
  originY: 0,
  flipX: false,
  flipY: false,
  penDelay: 0,
  decimals: 2,
  baud: 115200,
};

// pochitron2 (ESP32Klipper / klipper.pochitron/printer.cfg):
// CoreXY, X 0..79.5, Y 0..65, M3 = pen down (SET_PIN LASER), M5 = pen up.
// Style follows gcodes/card_opt.gcode: draw F3000, travel F4000.
export const PRESETS: Profile[] = ([
  {
    ...base,
    id: 'pochitron2',
    name: 'pochitron2 (ESP32Klipper)',
    width: 79.5,
    height: 65,
    drawSpeed: 3000,
    travelSpeed: 4000,
    accel: 15000,
    penUp: 'M5',
    penDown: 'M3',
    home: true,
    startGcode: POCHITRON_START,
    endGcode: POCHITRON_END,
    connection: 'moonraker',
    host: 'http://192.168.4.1',
  },
  {
    ...base,
    id: 'fraxinus0pen',
    name: 'Fraxinus0pen',
    width: 110,
    height: 160,
    drawSpeed: 3000,
    travelSpeed: 6000,
    accel: 15000,
    penUp: 'M5',
    penDown: 'M3',
    home: true,
    startGcode: POCHITRON_START,
    endGcode: POCHITRON_END,
    connection: 'moonraker',
    host: 'http://192.168.1.213',
  },
  {
    ...base,
    id: 'grbl-z',
    name: '汎用 GRBL (Z軸ペン, USBシリアル)',
    width: 200,
    height: 200,
    drawSpeed: 2000,
    travelSpeed: 5000,
    accel: 500,
    penUp: 'G0 Z5',
    penDown: 'G1 Z0 F1000',
    home: false,
    startGcode: 'G90\nG21\nG0 Z5',
    endGcode: 'G0 Z5\nG0 X0 Y0\nM2',
    connection: 'serial',
    host: '',
  },
] as Profile[]).map((p) => Object.assign(p, { headerV2: true, endV3: true }));

const KEY = 'stl2gcd.profiles.v1';
const CUR = 'stl2gcd.profile.current';

export function loadProfiles(): Profile[] {
  try {
    const s = localStorage.getItem(KEY);
    if (s) {
      const list = JSON.parse(s) as Profile[];
      // flags come from the saved data only, not from the preset defaults
      if (Array.isArray(list) && list.length) {
        return list.map((raw) => {
          const r = raw as Profile & { headerV2?: boolean; endV3?: boolean };
          return migrateHeader(normalizeProfile({ ...r, headerV2: !!r.headerV2, endV3: !!r.endV3 } as Profile));
        });
      }
    }
  } catch { /* ignore */ }
  return PRESETS.map((p) => ({ ...p }));
}

// v1 profiles: G28/G90/G21/pen-up were added automatically before the start G-code.
// Now the start G-code is the whole header; move the old automatic part into it.
const OLD_ENDS = ['G0 X40 Y55 F6000\nM18', 'G0 X0 Y150 F6000\nM18'];
function migrateHeader(p: Profile): Profile {
  const q = p as Profile & { headerV2?: boolean; endV3?: boolean };
  // header: v1 profiles, and v2 ones marked by mistake while the start G-code was still empty
  if (!q.headerV2 || (!q.endV3 && !p.startGcode.trim())) {
    const pen = p.penUp.trim();
    if (pen === 'M5' && !p.startGcode.trim()) {
      q.startGcode = POCHITRON_START;
    } else {
      q.startGcode = [p.home ? 'G28' : '', 'G90 ;Absolute programming', 'G21 ;Programming in millimeters (mm)', pen, p.startGcode]
        .filter((l) => l.trim()).join('\n');
    }
  }
  if (!q.endV3 && p.penUp.trim() === 'M5' && [...OLD_ENDS, 'M5\nM2'].includes(p.endGcode.trim())) q.endGcode = POCHITRON_END;
  q.headerV2 = true;
  q.endV3 = true;
  return q;
}

export function saveProfiles(list: Profile[], currentId: string) {
  localStorage.setItem(KEY, JSON.stringify(list));
  localStorage.setItem(CUR, currentId);
}

export function loadCurrentId(): string | null {
  return localStorage.getItem(CUR);
}

export function normalizeProfile(p: Partial<Profile>): Profile {
  const d = PRESETS[0];
  return { ...d, ...p, id: p.id || newId(), name: p.name || '名称未設定' } as Profile;
}

export function newId(): string {
  return 'p' + Math.random().toString(36).slice(2, 9);
}

/** Read machine limits and pen macros from a Klipper printer.cfg. */
export function profileFromPrinterCfg(text: string, name: string): Partial<Profile> {
  const sections = new Map<string, Map<string, string>>();
  let cur: Map<string, string> | null = null;
  let lastKey = '';
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(raw)) continue;
    const line = raw.replace(/\s+[#;].*$/, '');
    const sec = line.match(/^\[([^\]]+)\]/);
    if (sec) {
      cur = new Map();
      sections.set(sec[1].trim().toLowerCase(), cur);
      lastKey = '';
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^([A-Za-z0-9_]+)\s*[:=]\s*(.*)$/);
    if (kv) {
      lastKey = kv[1].toLowerCase();
      cur.set(lastKey, kv[2].trim());
    } else if (/^\s+\S/.test(line) && lastKey) {
      cur.set(lastKey, (cur.get(lastKey) + '\n' + line.trim()).trim());
    }
  }
  const num = (sec: string, key: string, def?: number) => {
    const v = sections.get(sec)?.get(key);
    const n = v === undefined ? NaN : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  };
  const p: Partial<Profile> = { name };
  const xmin = num('stepper_x', 'position_min', 0)!, xmax = num('stepper_x', 'position_max');
  const ymin = num('stepper_y', 'position_min', 0)!, ymax = num('stepper_y', 'position_max');
  if (xmax !== undefined) { p.originX = xmin; p.width = +(xmax - xmin).toFixed(3); }
  if (ymax !== undefined) { p.originY = ymin; p.height = +(ymax - ymin).toFixed(3); }
  const acc = num('printer', 'max_accel');
  if (acc) p.accel = acc;
  const vmax = num('printer', 'max_velocity');
  if (vmax) p.travelSpeed = Math.min(p.travelSpeed ?? 4000, vmax * 60);
  const has = (s: string) => sections.has(s);
  if (has('gcode_macro pen_up') && has('gcode_macro pen_down')) {
    p.penUp = 'PEN_UP';
    p.penDown = 'PEN_DOWN';
  } else if (has('gcode_macro m3') && has('gcode_macro m5')) {
    p.penUp = 'M5';
    p.penDown = 'M3';
  }
  p.home = has('homing_override') || sections.get('stepper_x')?.has('endstop_pin') || false;
  return p;
}
