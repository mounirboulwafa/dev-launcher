import fs from 'node:fs';
import path from 'node:path';
import type { LogLine } from './LogStore';

/**
 * Append-only log file with size-based rotation: app.log, app.log.1 … app.log.(maxFiles-1).
 * Lines arrive already redacted (LogStore redacts before emitting). Writes are batched.
 */
export class RotatingLog {
  private pending: string[] = [];
  private size = 0;
  private timer: NodeJS.Timeout | null = null;
  readonly file: string;

  constructor(
    readonly dir: string,
    readonly base: string,
    private maxBytes = 2 * 1024 * 1024,
    private maxFiles = 5,
    private flushMs = 250,
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, `${base}.log`);
    try {
      this.size = fs.statSync(this.file).size;
    } catch {
      this.size = 0;
    }
  }

  configure(maxBytes: number, maxFiles: number): void {
    this.maxBytes = Math.max(64 * 1024, maxBytes);
    this.maxFiles = Math.max(1, Math.min(50, maxFiles));
  }

  static format(line: LogLine): string {
    const tag = line.stream === 'stderr' ? 'ERR' : line.stream === 'system' ? 'SYS' : 'OUT';
    return `${new Date(line.ts).toISOString()} ${tag} ${line.text}\n`;
  }

  static parse(raw: string): { ts: number; stream: LogLine['stream']; text: string } | null {
    const m = /^(\S+) (OUT|ERR|SYS) (.*)$/.exec(raw);
    if (!m) return null;
    return { ts: Date.parse(m[1]), stream: m[2] === 'ERR' ? 'stderr' : m[2] === 'SYS' ? 'system' : 'stdout', text: m[3] };
  }

  write(line: LogLine): void {
    this.pending.push(RotatingLog.format(line));
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  /** Synchronous so it can run on quit. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return;
    const chunk = this.pending.join('');
    this.pending = [];
    const bytes = Buffer.byteLength(chunk);
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    fs.appendFileSync(this.file, chunk, { mode: 0o600 });
    this.size += bytes;
  }

  rotate(): void {
    const name = (i: number) => (i === 0 ? this.file : `${this.file}.${i}`);
    try {
      fs.unlinkSync(name(this.maxFiles - 1));
    } catch {
      /* none */
    }
    for (let i = this.maxFiles - 2; i >= 0; i--) {
      try {
        fs.renameSync(name(i), name(i + 1));
      } catch {
        /* gap */
      }
    }
    this.size = 0;
  }

  /** All files, newest first. */
  files(): string[] {
    const out: string[] = [];
    for (let i = 0; i < this.maxFiles + 5; i++) {
      const f = i === 0 ? this.file : `${this.file}.${i}`;
      if (fs.existsSync(f)) out.push(f);
    }
    return out;
  }

  /** The last `limit` lines across rotated files (oldest first), optionally filtered. */
  readTail(limit: number, filter?: (text: string, stream: LogLine['stream']) => boolean): { ts: number; stream: LogLine['stream']; text: string }[] {
    this.flush();
    const out: { ts: number; stream: LogLine['stream']; text: string }[] = [];
    for (const f of this.files()) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        const p = RotatingLog.parse(lines[i]);
        if (p && (!filter || filter(p.text, p.stream))) out.push(p);
      }
      if (out.length >= limit) break;
    }
    return out.reverse();
  }

  clear(): void {
    this.pending = [];
    for (const f of this.files()) fs.unlinkSync(f);
    this.size = 0;
  }
}
