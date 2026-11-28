import { EventEmitter } from 'node:events';

export interface LogLine {
  seq: number;
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export class RingBuffer<T> {
  private items: T[] = [];
  constructor(private readonly capacity: number) {}
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }
  toArray(): T[] {
    return this.items.slice();
  }
  tail(n: number): T[] {
    return this.items.slice(-n);
  }
  clear(): void {
    this.items = [];
  }
  get size(): number {
    return this.items.length;
  }
}

/** Replace each known secret value with ●●●. Values shorter than 4 chars are ignored to avoid shredding logs. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('●●●');
  }
  return out;
}

/**
 * In-memory per-app logs. Emits 'line' (appId, LogLine).
 * Redaction is applied before anything is stored or emitted.
 */
export class LogStore extends EventEmitter {
  private buffers = new Map<string, RingBuffer<LogLine>>();
  private partial = new Map<string, string>();
  private secrets = new Map<string, string[]>();
  private seq = 0;

  constructor(private readonly capacity = 5000) {
    super();
  }

  setSecrets(appId: string, values: string[]): void {
    this.secrets.set(appId, values);
  }

  private buf(appId: string): RingBuffer<LogLine> {
    let b = this.buffers.get(appId);
    if (!b) this.buffers.set(appId, (b = new RingBuffer<LogLine>(this.capacity)));
    return b;
  }

  /** Feed a raw chunk; complete lines are stored, the remainder is kept for the next chunk. */
  write(appId: string, stream: LogLine['stream'], chunk: string): void {
    const key = `${appId}\0${stream}`;
    const data = (this.partial.get(key) ?? '') + chunk;
    const lines = data.split(/\r?\n/);
    this.partial.set(key, lines.pop() ?? '');
    for (const l of lines) this.add(appId, stream, l);
  }

  flush(appId: string): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      const key = `${appId}\0${stream}`;
      const rest = this.partial.get(key);
      if (rest) this.add(appId, stream, rest);
      this.partial.delete(key);
    }
  }

  system(appId: string, text: string): void {
    this.add(appId, 'system', text);
  }

  private add(appId: string, stream: LogLine['stream'], text: string): void {
    const line: LogLine = { seq: ++this.seq, ts: Date.now(), stream, text: redact(text, this.secrets.get(appId) ?? []) };
    this.buf(appId).push(line);
    this.emit('line', appId, line);
  }

  get(appId: string): LogLine[] {
    return this.buf(appId).toArray();
  }

  tail(appId: string, n: number): LogLine[] {
    return this.buf(appId).tail(n);
  }

  clear(appId: string): void {
    this.buf(appId).clear();
  }
}
