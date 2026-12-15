// Stream G-code over USB serial (Web Serial API) to GRBL / Marlin style
// controllers: one line at a time, next line after "ok".
// (A Klipper MCU does not take G-code over serial: use the Moonraker API.)

type SerialPortLike = any;

export class SerialStreamer {
  private port: SerialPortLike | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reading = false;
  private waiters: ((line: string) => void)[] = [];
  private paused = false;
  private stopReq = false;
  running = false;
  onLog: (s: string) => void = () => {};
  onProgress: (done: number, total: number) => void = () => {};

  static supported(): boolean {
    return 'serial' in navigator;
  }

  get connected() { return !!this.port; }

  async connect(baud: number) {
    const port = await (navigator as any).serial.requestPort();
    await port.open({ baudRate: baud });
    this.port = port;
    this.writer = port.writable.getWriter();
    this.readLoop();
    this.onLog(`シリアル接続 ${baud}bps`);
  }

  async disconnect() {
    this.stopReq = true;
    try { this.writer?.releaseLock(); } catch { /* */ }
    this.reading = false;
    try { await this.port?.close(); } catch { /* */ }
    this.port = null;
    this.writer = null;
    this.onLog('シリアル切断');
  }

  private async readLoop() {
    this.reading = true;
    const dec = new TextDecoder();
    let buf = '';
    while (this.port?.readable && this.reading) {
      const reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.search(/\r?\n/)) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1).replace(/^\n/, '');
            if (!line) continue;
            if (/^(ok|error)/i.test(line)) this.waiters.shift()?.(line);
            else this.onLog('< ' + line);
            if (/^error/i.test(line)) this.onLog('< ' + line);
          }
        }
      } catch (e) {
        this.onLog('読み取りエラー: ' + (e as Error).message);
        break;
      } finally {
        reader.releaseLock();
      }
    }
  }

  private async writeRaw(s: string) {
    await this.writer!.write(new TextEncoder().encode(s));
  }

  async sendLine(line: string): Promise<string> {
    if (!this.writer) throw new Error('未接続');
    const p = new Promise<string>((res) => this.waiters.push(res));
    await this.writeRaw(line + '\n');
    return p;
  }

  async stream(gcode: string) {
    if (this.running) throw new Error('送信中です');
    const lines = gcode.split(/\r?\n/).map((l) => l.replace(/;.*$/, '').trim()).filter((l) => l);
    this.running = true;
    this.stopReq = false;
    this.paused = false;
    try {
      for (let i = 0; i < lines.length; i++) {
        while (this.paused && !this.stopReq) await new Promise((r) => setTimeout(r, 100));
        if (this.stopReq) { this.onLog('送信を中止しました'); break; }
        const r = await this.sendLine(lines[i]);
        if (/^error/i.test(r)) this.onLog(`エラー（${i + 1} 行目 "${lines[i]}"）: ${r}`);
        this.onProgress(i + 1, lines.length);
      }
    } finally {
      this.running = false;
      this.waiters = [];
    }
  }

  pause() { this.paused = true; }
  resume() { this.paused = false; }
  stop() { this.stopReq = true; this.paused = false; }
}
