// Tiny ANSI SGR parser for log display. Pure; shared by the renderer and tests.

export interface AnsiSegment {
  text: string;
  fg?: string; // css class suffix, e.g. 'red', 'bright-blue'
  bold?: boolean;
  dim?: boolean;
  url?: string;
}

const COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
// eslint-disable-next-line no-control-regex
const ESC = /\x1b\[([0-9;?]*)([A-Za-z])/g;
const URL_RE = /\bhttps?:\/\/[^\s"'<>`)\]]+/g;

export function stripAnsi(s: string): string {
  return s.replace(ESC, '');
}

export function parseAnsi(input: string): AnsiSegment[] {
  const out: AnsiSegment[] = [];
  let style: Omit<AnsiSegment, 'text'> = {};
  let last = 0;
  const push = (text: string) => {
    if (text) out.push({ text, ...style });
  };
  ESC.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ESC.exec(input))) {
    push(input.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== 'm') continue; // cursor movement etc.: drop
    const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) style = {};
      else if (c === 1) style = { ...style, bold: true };
      else if (c === 2) style = { ...style, dim: true };
      else if (c === 22) style = { ...style, bold: false, dim: false };
      else if (c >= 30 && c <= 37) style = { ...style, fg: COLORS[c - 30] };
      else if (c >= 90 && c <= 97) style = { ...style, fg: `bright-${COLORS[c - 90]}` };
      else if (c === 39) style = { ...style, fg: undefined };
      else if (c === 38 && codes[i + 1] === 5) i += 2; // 256-color: ignore
      else if (c === 38 && codes[i + 1] === 2) i += 4; // truecolor: ignore
    }
  }
  push(input.slice(last));
  return linkify(out);
}

/** Split segments so URLs become their own clickable segments. */
export function linkify(segs: AnsiSegment[]): AnsiSegment[] {
  const out: AnsiSegment[] = [];
  for (const s of segs) {
    let last = 0;
    URL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_RE.exec(s.text))) {
      const url = m[0].replace(/[.,;:]+$/, '');
      if (m.index > last) out.push({ ...s, text: s.text.slice(last, m.index) });
      out.push({ ...s, text: url, url });
      last = m.index + url.length;
    }
    if (last < s.text.length) out.push({ ...s, text: s.text.slice(last) });
  }
  return out;
}

/** Heuristic used by the "errors only" filter. */
export function isErrorLine(text: string, stream: string): boolean {
  if (stream === 'stderr') return !/^\s*(warn|warning|info|debug)\b/i.test(stripAnsi(text)) || /error/i.test(text);
  return /\b(error|exception|fatal|failed|unhandled|ECONNREFUSED|EADDRINUSE|ERR!)\b/i.test(stripAnsi(text)) || /^\s+at .+\(.+:\d+:\d+\)$/.test(stripAnsi(text));
}
