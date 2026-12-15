import type { Profile } from './core/plot';

/** 2D plot preview of the paper: area, grid, pen paths, travels, simulation. */
export class Preview2D {
  private ctx: CanvasRenderingContext2D;
  private profile: Profile | null = null;
  private paths: Float64Array[] = [];
  private joinTol = 0;
  private cum: Float64Array = new Float64Array(0); // per path: cumulative (travel+draw) at path end
  private pathStartCum: Float64Array = new Float64Array(0);
  private total = 0;
  progress = 1; // 0..1
  showTravel = true;
  penWidth = 0.5; // mm, used when lineMode = 'pen'
  lineMode = '1'; // 'hair' | '1' | '2' (screen px) | 'pen' (pen width in mm)
  private scale = 1;
  private ox = 0;
  private oy = 0;
  private userView = false;
  private dpr = 1;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement!);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const k = Math.exp(-e.deltaY * 0.0015);
      const r = canvas.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      this.ox = mx - (mx - this.ox) * k;
      this.oy = my - (my - this.oy) * k;
      this.scale *= k;
      this.userView = true;
      this.draw();
    }, { passive: false });
    let drag: { x: number; y: number } | null = null;
    canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      this.ox += e.clientX - drag.x;
      this.oy += e.clientY - drag.y;
      drag = { x: e.clientX, y: e.clientY };
      this.userView = true;
      this.draw();
    });
    canvas.addEventListener('pointerup', () => { drag = null; });
    canvas.addEventListener('dblclick', () => { this.userView = false; this.fit(); this.draw(); });
    this.resize();
  }

  set(profile: Profile, paths: Float64Array[], joinTol: number) {
    const sizeChanged = !this.profile || this.profile.width !== profile.width || this.profile.height !== profile.height;
    this.profile = profile;
    this.paths = paths;
    this.joinTol = joinTol;
    this.cum = new Float64Array(paths.length);
    this.pathStartCum = new Float64Array(paths.length);
    let c = 0, px = 0, py = 0;
    paths.forEach((pl, i) => {
      c += Math.hypot(pl[0] - px, pl[1] - py);
      this.pathStartCum[i] = c;
      for (let k = 2; k < pl.length; k += 2) c += Math.hypot(pl[k] - pl[k - 2], pl[k + 1] - pl[k - 1]);
      this.cum[i] = c;
      px = pl[pl.length - 2]; py = pl[pl.length - 1];
    });
    this.total = c;
    if (sizeChanged || !this.userView) this.fit();
    this.draw();
  }

  private resize() {
    const p = this.canvas.parentElement!;
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, p.clientWidth * this.dpr);
    this.canvas.height = Math.max(1, p.clientHeight * this.dpr);
    this.canvas.style.width = p.clientWidth + 'px';
    this.canvas.style.height = p.clientHeight + 'px';
    if (!this.userView) this.fit();
    this.draw();
  }

  private fit() {
    if (!this.profile) return;
    const w = this.canvas.width / this.dpr, h = this.canvas.height / this.dpr;
    const pad = 36;
    this.scale = Math.min((w - 2 * pad) / this.profile.width, (h - 2 * pad) / this.profile.height);
    this.ox = (w - this.profile.width * this.scale) / 2;
    this.oy = (h + this.profile.height * this.scale) / 2;
  }

  /** paper mm -> CSS px (Y up) */
  private X(x: number) { return this.ox + x * this.scale; }
  private Y(y: number) { return this.oy - y * this.scale; }

  /** Head position at the current progress, paper mm. */
  headAt(): [number, number] | null {
    if (!this.paths.length) return null;
    const target = this.progress * this.total;
    let px = 0, py = 0;
    for (let i = 0; i < this.paths.length; i++) {
      const pl = this.paths[i];
      const s = this.pathStartCum[i];
      if (target <= s) {
        const prev = i ? this.cum[i - 1] : 0;
        const t = s - prev > 0 ? (target - prev) / (s - prev) : 1;
        return [px + (pl[0] - px) * t, py + (pl[1] - py) * t];
      }
      if (target <= this.cum[i]) {
        let c = s;
        for (let k = 2; k < pl.length; k += 2) {
          const d = Math.hypot(pl[k] - pl[k - 2], pl[k + 1] - pl[k - 1]);
          if (c + d >= target) {
            const t = d > 0 ? (target - c) / d : 1;
            return [pl[k - 2] + (pl[k] - pl[k - 2]) * t, pl[k - 1] + (pl[k + 1] - pl[k - 1]) * t];
          }
          c += d;
        }
      }
      px = pl[pl.length - 2]; py = pl[pl.length - 1];
    }
    return [px, py];
  }

  draw() {
    const ctx = this.ctx;
    const W = this.canvas.width / this.dpr, H = this.canvas.height / this.dpr;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(0, 0, W, H);
    const p = this.profile;
    if (!p) return;
    // paper area
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(this.X(0), this.Y(p.height), p.width * this.scale, p.height * this.scale);
    // grid
    const minor = this.scale > 6 ? 1 : this.scale > 2 ? 5 : 10;
    ctx.lineWidth = 1;
    for (let gx = 0; gx <= p.width + 1e-9; gx += minor) {
      ctx.strokeStyle = Math.abs(gx % 10) < 1e-9 ? '#dbe3ee' : '#f0f3f7';
      ctx.beginPath(); ctx.moveTo(this.X(gx), this.Y(0)); ctx.lineTo(this.X(gx), this.Y(p.height)); ctx.stroke();
    }
    for (let gy = 0; gy <= p.height + 1e-9; gy += minor) {
      ctx.strokeStyle = Math.abs(gy % 10) < 1e-9 ? '#dbe3ee' : '#f0f3f7';
      ctx.beginPath(); ctx.moveTo(this.X(0), this.Y(gy)); ctx.lineTo(this.X(p.width), this.Y(gy)); ctx.stroke();
    }
    ctx.strokeStyle = '#64748b';
    ctx.strokeRect(this.X(0), this.Y(p.height), p.width * this.scale, p.height * this.scale);
    // machine origin and axes
    const o0x = p.flipX ? p.width : 0, o0y = p.flipY ? p.height : 0;
    const ax = p.flipX ? -1 : 1, ay = p.flipY ? -1 : 1;
    const L = Math.min(p.width, p.height) * 0.12;
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ef4444';
    ctx.beginPath(); ctx.moveTo(this.X(o0x), this.Y(o0y)); ctx.lineTo(this.X(o0x + ax * L), this.Y(o0y)); ctx.stroke();
    ctx.strokeStyle = '#22c55e';
    ctx.beginPath(); ctx.moveTo(this.X(o0x), this.Y(o0y)); ctx.lineTo(this.X(o0x), this.Y(o0y + ay * L)); ctx.stroke();
    ctx.fillStyle = '#334155';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`${p.width} mm`, this.X(p.width / 2), this.Y(0) + 16);
    ctx.save();
    ctx.translate(this.X(0) - 10, this.Y(p.height / 2));
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(`${p.height} mm`, 0, 0);
    ctx.restore();
    ctx.fillStyle = '#ef4444';
    ctx.fillText('X', this.X(o0x + ax * L * 1.25), this.Y(o0y) + 4);
    ctx.fillStyle = '#22c55e';
    ctx.fillText('Y', this.X(o0x), this.Y(o0y + ay * L * 1.3) + 4);

    // paths
    const target = this.progress * this.total;
    const full = this.progress >= 1;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const penW = this.lineMode === 'pen' ? Math.max(0.5, this.scale * this.penWidth)
      : this.lineMode === 'hair' ? 1 / this.dpr : this.lineMode === '2' ? 2 : 1;
    // travels
    if (this.showTravel) {
      ctx.strokeStyle = 'rgba(239,68,68,0.45)';
      ctx.lineWidth = 0.8;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      let px = 0, py = 0;
      for (let i = 0; i < this.paths.length; i++) {
        const pl = this.paths[i];
        if (!full && (i ? this.cum[i - 1] : 0) > target) break;
        if (Math.hypot(pl[0] - px, pl[1] - py) > this.joinTol || i === 0) {
          ctx.moveTo(this.X(px), this.Y(py));
          ctx.lineTo(this.X(pl[0]), this.Y(pl[1]));
        }
        px = pl[pl.length - 2]; py = pl[pl.length - 1];
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // not-yet-drawn paths (light), drawn paths (dark)
    if (!full) {
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = penW;
      ctx.beginPath();
      for (const pl of this.paths) this.trace(pl, pl.length);
      ctx.stroke();
    }
    ctx.strokeStyle = '#1e3a8a';
    ctx.lineWidth = penW;
    ctx.beginPath();
    for (let i = 0; i < this.paths.length; i++) {
      const pl = this.paths[i];
      if (full || this.cum[i] <= target) { this.trace(pl, pl.length); continue; }
      if (this.pathStartCum[i] >= target) break;
      // partially drawn path
      let c = this.pathStartCum[i];
      ctx.moveTo(this.X(pl[0]), this.Y(pl[1]));
      for (let k = 2; k < pl.length; k += 2) {
        const d = Math.hypot(pl[k] - pl[k - 2], pl[k + 1] - pl[k - 1]);
        if (c + d >= target) {
          const t = d > 0 ? (target - c) / d : 1;
          ctx.lineTo(this.X(pl[k - 2] + (pl[k] - pl[k - 2]) * t), this.Y(pl[k - 1] + (pl[k + 1] - pl[k - 1]) * t));
          break;
        }
        ctx.lineTo(this.X(pl[k]), this.Y(pl[k + 1]));
        c += d;
      }
      break;
    }
    ctx.stroke();
    if (!full) {
      const h = this.headAt();
      if (h) {
        ctx.fillStyle = '#ef4444';
        ctx.beginPath();
        ctx.arc(this.X(h[0]), this.Y(h[1]), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private trace(pl: Float64Array, n: number) {
    const ctx = this.ctx;
    ctx.moveTo(this.X(pl[0]), this.Y(pl[1]));
    for (let k = 2; k < n; k += 2) ctx.lineTo(this.X(pl[k]), this.Y(pl[k + 1]));
  }
}
