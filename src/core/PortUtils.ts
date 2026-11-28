import net from 'node:net';
import { execFile } from 'node:child_process';
import type { PortHolder } from './types';

export const MIN_PORT = 1024;
export const MAX_PORT = 65535;

export function validatePort(value: unknown): string | null {
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return 'Port must be a whole number';
  if (n < MIN_PORT || n > MAX_PORT) return `Port must be between ${MIN_PORT} and ${MAX_PORT}`;
  return null;
}

function run(cmd: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      // lsof exits 1 when nothing matches; treat that as empty output.
      resolve(stdout ?? '');
    });
  });
}

/** Parse `lsof -F pcn` output into port -> holders. */
export function parseLsofListeners(out: string): Map<number, PortHolder[]> {
  const map = new Map<number, PortHolder[]>();
  let pid = 0;
  let command = '';
  for (const line of out.split('\n')) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') pid = Number(val);
    else if (tag === 'c') command = val;
    else if (tag === 'n') {
      const port = Number(val.slice(val.lastIndexOf(':') + 1));
      if (!Number.isFinite(port) || port <= 0) continue;
      const list = map.get(port) ?? [];
      if (!list.some((h) => h.pid === pid)) list.push({ pid, command });
      map.set(port, list);
    }
  }
  return map;
}

/** Every TCP listener on the machine, in one lsof call. */
export async function allListeners(): Promise<Map<number, PortHolder[]>> {
  return parseLsofListeners(await run('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']));
}

export async function portListeners(port: number): Promise<PortHolder[]> {
  const out = await run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pcn']);
  return parseLsofListeners(out).get(port) ?? [];
}

/** Ports that processes in a given process group listen on. */
export async function listenersOfGroup(pgid: number): Promise<number[]> {
  const out = await run('/usr/sbin/lsof', ['-nP', '-a', '-g', String(pgid), '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']);
  return [...parseLsofListeners(out).keys()];
}

/** Working directories of the given pids. */
export async function cwdsOf(pids: number[]): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (!pids.length) return result;
  const out = await run('/usr/sbin/lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-F', 'pn']);
  let pid = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) result.set(pid, line.slice(1));
  }
  return result;
}

/** True when nothing can be listening on the port on loopback. */
export function canBind(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export async function isPortFree(port: number): Promise<boolean> {
  // lsof catches wildcard (*:port) listeners that a 127.0.0.1 bind test can miss on macOS.
  if ((await portListeners(port)).length) return false;
  return canBind(port);
}

/**
 * Scan upward from `start` for a free port, skipping `exclude` (ports
 * reserved by other registered apps).
 */
export async function findFreePort(
  start: number,
  exclude: Set<number> = new Set(),
  isFree: (port: number) => Promise<boolean> = isPortFree,
  maxTries = 200,
): Promise<number> {
  let port = Math.max(MIN_PORT, start);
  for (let i = 0; i < maxTries && port <= MAX_PORT; i++, port++) {
    if (exclude.has(port)) continue;
    if (await isFree(port)) return port;
  }
  throw new Error(`No free port found from ${start} after ${maxTries} tries`);
}

// ---- process tree helpers ----

export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  comm: string;
}

export async function psTable(): Promise<PsRow[]> {
  const out = await run('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,comm=']);
  const rows: PsRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], comm: m[4].trim() });
  }
  return rows;
}

export function descendants(rows: PsRow[], root: number): number[] {
  const byParent = new Map<number, number[]>();
  for (const r of rows) byParent.set(r.ppid, [...(byParent.get(r.ppid) ?? []), r.pid]);
  const out: number[] = [];
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop()!;
    for (const child of byParent.get(pid) ?? []) {
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
}

const SHELLS = /(^|\/)-?(zsh|bash|sh|fish|login|tmux|screen)$/;

/**
 * Which pids to kill to stop an externally started (adopted or foreign)
 * listener: its whole process group unless that group is led by an
 * interactive shell, in which case just the process and its descendants.
 */
export async function killTargetsFor(pid: number): Promise<number[]> {
  const rows = await psTable();
  const me = rows.find((r) => r.pid === pid);
  if (!me) return [];
  const leader = rows.find((r) => r.pid === me.pgid);
  const ownPgid = rows.find((r) => r.pid === process.pid)?.pgid;
  const groupIsSafe = me.pgid > 1 && me.pgid !== ownPgid && !(leader && SHELLS.test(leader.comm));
  const set = new Set<number>([pid, ...descendants(rows, pid)]);
  if (groupIsSafe) {
    for (const r of rows) if (r.pgid === me.pgid) set.add(r.pid);
    for (const p of [...set]) for (const d of descendants(rows, p)) set.add(d);
  }
  set.delete(process.pid);
  return [...set];
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SIGTERM the pids, SIGKILL whatever survives `graceMs`. Resolves true when all are gone. */
export async function terminate(pids: number[], graceMs = 5000): Promise<boolean> {
  pids.forEach((p) => signal(p, 'SIGTERM'));
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!pids.some(isAlive)) return true;
    await wait(100);
  }
  pids.filter(isAlive).forEach((p) => signal(p, 'SIGKILL'));
  await wait(200);
  return !pids.some(isAlive);
}

/** Signal a whole process group we created (detached spawn => pgid == pid). */
export function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    /* group gone */
  }
}

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
