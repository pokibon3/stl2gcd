// Moonraker-compatible HTTP API (Klipper + Moonraker, ESP32Klipper's built-in server).
// ESP32Klipper answers CORS preflights, so the browser can talk to it directly.

export interface PrinterStatus {
  state: string; // standby / printing / paused / complete / cancelled / error
  filename: string;
  progress: number; // 0..1
  position: number[] | null;
  message: string;
}

export class Moonraker {
  constructor(public base: string) {
    this.base = base.replace(/\/+$/, '');
    if (this.base && !/^https?:\/\//.test(this.base)) this.base = 'http://' + this.base;
  }

  private async req(path: string, init?: RequestInit, timeoutMs = 8000): Promise<any> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(this.base + path, { ...init, signal: ctl.signal });
      const text = await r.text();
      let j: any = null;
      try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
      if (!r.ok) throw new Error(j?.error?.message || `HTTP ${r.status}`);
      return j?.result ?? j;
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new Error('タイムアウト（接続先を確認してください）');
      if (e instanceof TypeError) throw new Error(`接続できません: ${this.base}（アドレス、同じネットワークか、https ページからの http 接続でないかを確認）`);
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  info() {
    return this.req('/printer/info');
  }

  async upload(name: string, gcode: string, startPrint: boolean): Promise<void> {
    const fd = new FormData();
    fd.append('file', new Blob([gcode], { type: 'text/plain' }), name);
    fd.append('root', 'gcodes');
    if (startPrint) fd.append('print', 'true');
    await this.req('/server/files/upload', { method: 'POST', body: fd }, 120000);
  }

  start(name: string) {
    return this.req(`/printer/print/start?filename=${encodeURIComponent(name)}`, { method: 'POST' });
  }
  pause() { return this.req('/printer/print/pause', { method: 'POST' }); }
  resume() { return this.req('/printer/print/resume', { method: 'POST' }); }
  cancel() { return this.req('/printer/print/cancel', { method: 'POST' }); }
  /** Delete gcodes/<name>. Moonraker: DELETE /server/files/gcodes/<name>;
   *  ESP32Klipper maps HTTP paths to methods, so it takes POST /server/files/delete_file. */
  async deleteFile(name: string): Promise<void> {
    const enc = name.split('/').map(encodeURIComponent).join('/');
    try {
      await this.req(`/server/files/gcodes/${enc}`, { method: 'DELETE' });
    } catch (e1) {
      try {
        await this.req(`/server/files/delete_file?path=${encodeURIComponent('gcodes/' + name)}`, { method: 'POST' });
      } catch {
        throw e1;
      }
    }
  }
  emergencyStop() { return this.req('/printer/emergency_stop', { method: 'POST' }); }
  script(gcode: string) {
    return this.req(`/printer/gcode/script?script=${encodeURIComponent(gcode)}`, { method: 'POST' }, 60000);
  }

  async status(): Promise<PrinterStatus> {
    const r = await this.req('/printer/objects/query?print_stats&virtual_sdcard&toolhead&webhooks');
    const s = r?.status ?? {};
    return {
      state: s.print_stats?.state ?? s.webhooks?.state ?? '?',
      filename: s.print_stats?.filename ?? '',
      progress: s.virtual_sdcard?.progress ?? 0,
      position: s.toolhead?.position ?? null,
      message: s.print_stats?.message || s.webhooks?.state_message || '',
    };
  }
}
