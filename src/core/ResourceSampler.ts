import { execFile } from 'node:child_process';

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  cpu: number;
  rssKb: number;
}

export interface ResourceUsage {
  cpu: number; // percent of one core, summed over the tree
  memMb: number;
  procs: number;
}

export function parsePs(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)/.exec(line);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], cpu: +m[4], rssKb: +m[5] });
  }
  return rows;
}

/** Root pid + its whole tree, plus everything sharing `pgid` (if given). */
export function treeUsage(rows: ProcRow[], root: { pid: number; pgid?: number }): ResourceUsage {
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) byParent.set(r.ppid, [...(byParent.get(r.ppid) ?? []), r]);
  const seen = new Set<number>();
  const stack: number[] = [];
  const add = (pid: number) => {
    if (seen.has(pid)) return;
    seen.add(pid);
    stack.push(pid);
  };
  if (rows.some((r) => r.pid === root.pid)) add(root.pid);
  if (root.pgid) for (const r of rows) if (r.pgid === root.pgid) add(r.pid);
  while (stack.length) for (const c of byParent.get(stack.pop()!) ?? []) add(c.pid);
  let cpu = 0;
  let kb = 0;
  for (const r of rows) {
    if (seen.has(r.pid)) {
      cpu += r.cpu;
      kb += r.rssKb;
    }
  }
  return { cpu: Math.round(cpu * 10) / 10, memMb: Math.round(kb / 102.4) / 10, procs: seen.size };
}

export function sampleAll(): Promise<ProcRow[]> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,%cpu=,rss='], { maxBuffer: 8 * 1024 * 1024 }, (_e, out) =>
      resolve(parsePs(out ?? '')),
    );
  });
}
