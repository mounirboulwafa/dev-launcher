#!/usr/bin/env node
// dl: command-line client for Dev Launcher. Talks to the app over its Unix socket (no TCP).
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline';
import type { Command, Response } from '../core/protocol';
import type { AppSnapshot } from '../core/types';
import type { LogLine } from '../core/LogStore';

const SOCKET = process.env.DL_SOCKET || path.join(os.homedir(), 'Library/Application Support/Dev Launcher/dl.sock');

const HELP = `dl: control Dev Launcher from the terminal

Usage:
  dl list                         apps and groups with status
  dl status [app]                 status (one app or all)
  dl start <app|group|all>        start (groups start in order)
  dl stop <app|group|all>
  dl restart <app|group|all>
  dl logs <app> [-f] [-n N]       recent logs; -f follows
  dl port <app> [new-port]        show or change the saved port
  dl open <app>                   open in the browser
  dl kill-port <app> <pid>        kill a foreign process holding the app's port (asks first)
  dl supervisor                   who is serving: the app itself or the background supervisor

Options:
  --json        machine-readable output
  --launch      start Dev Launcher if it isn't running
  --no-wait     start/restart return immediately instead of waiting for health
  -h, --help
`;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const json = flags.has('--json');
const pos = args.filter((a, i) => !a.startsWith('-') && !(args[i - 1] === '-n'));

function connect(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(SOCKET);
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
}

async function connectOrLaunch(): Promise<net.Socket> {
  try {
    return await connect();
  } catch {
    if (!flags.has('--launch')) {
      fail(`Dev Launcher is not running (no socket at ${SOCKET}).\nStart it, or run again with --launch.`, 3);
    }
    spawnSync('/usr/bin/open', ['-a', 'Dev Launcher']);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        return await connect();
      } catch {
        /* keep waiting */
      }
    }
    fail('Launched Dev Launcher but its socket did not appear within 10s.', 3);
  }
}

function fail(msg: string, code = 1): never {
  if (json) process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  else process.stderr.write(`dl: ${msg}\n`);
  process.exit(code);
}

let nextId = 1;
const pending = new Map<number, (r: Response) => void>();
let onLog: ((l: LogLine) => void) | null = null;

async function session(): Promise<{ call: (cmd: Command) => Promise<unknown>; follow: (app: string, fn: (l: LogLine) => void) => void; close: () => void }> {
  const sock = await connectOrLaunch();
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.log && onLog) onLog(msg.log);
      else if (msg.res) pending.get(msg.id)?.(msg.res);
    }
  });
  sock.on('close', () => {
    if (onLog) process.exit(0);
  });
  return {
    call: (cmd) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, (r) => {
          pending.delete(id);
          if (!r.ok) fail(r.error);
          resolve(r.data);
        });
        sock.write(JSON.stringify({ id, cmd }) + '\n');
      }),
    follow: (app, fn) => {
      onLog = fn;
      sock.write(JSON.stringify({ id: nextId++, follow: app }) + '\n');
    },
    close: () => sock.end(),
  };
}

const DOT: Record<string, string> = { running: '\x1b[32m●\x1b[0m', starting: '\x1b[33m◐\x1b[0m', stopping: '\x1b[33m◑\x1b[0m', stopped: '\x1b[90m○\x1b[0m', error: '\x1b[31m✕\x1b[0m', 'port-in-use': '\x1b[31m!\x1b[0m' };

function printApps(apps: AppSnapshot[]): void {
  if (!apps.length) {
    process.stdout.write('No apps yet. Add one in Dev Launcher (drop a project folder on its window).\n');
    return;
  }
  const w = Math.max(4, ...apps.map((a) => a.id.length));
  for (const a of apps) {
    const port = a.activePort ?? a.port;
    const extra = [a.adopted ? 'adopted' : '', a.pid ? `pid ${a.pid}` : '', a.message ?? a.notice ?? ''].filter(Boolean).join('  ');
    process.stdout.write(`${DOT[a.status] ?? '?'} ${a.id.padEnd(w)}  ${a.status.padEnd(11)} :${String(port).padEnd(5)}  ${extra}\n`);
  }
}

function ask(q: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((r) => rl.question(q, (a) => (rl.close(), r(/^y(es)?$/i.test(a.trim())))));
}

async function appId(s: { call: (cmd: Command) => Promise<unknown> }, target: string): Promise<string> {
  const r = (await s.call({ type: 'resolve', target })) as { kind: string; id: string };
  if (r.kind !== 'app') fail(`"${target}" is a group; this command needs an app`);
  return r.id;
}

async function main(): Promise<void> {
  const [verb, target, extra] = pos;
  if (!verb || flags.has('-h') || flags.has('--help')) {
    process.stdout.write(HELP);
    return;
  }
  const s = await session();
  const out = (data: unknown, human: () => void) => (json ? process.stdout.write(JSON.stringify(data, null, 2) + '\n') : human());

  switch (verb) {
    case 'list':
    case 'ls': {
      const apps = (await s.call({ type: 'list' })) as AppSnapshot[];
      const groups = (await s.call({ type: 'listGroups' })) as { id: string; name: string; appIds: string[] }[];
      out({ apps, groups }, () => {
        printApps(apps);
        if (groups.length) process.stdout.write(`\nGroups:\n${groups.map((g) => `  ${g.id}  (${g.appIds.join(' → ')})`).join('\n')}\n`);
      });
      break;
    }
    case 'status': {
      let apps = (await s.call({ type: 'list' })) as AppSnapshot[];
      if (target) apps = apps.filter((a) => a.id === target || a.name.toLowerCase() === target.toLowerCase());
      if (target && !apps.length) fail(`No app named "${target}"`);
      out(target ? apps[0] : apps, () => printApps(apps));
      if (target && apps[0].status !== 'running') process.exitCode = 2;
      break;
    }
    case 'start':
    case 'stop':
    case 'restart':
    case 'open': {
      if (!target) fail(`Usage: dl ${verb} <app|group|all>`);
      await s.call({ type: 'run', action: verb, target });
      let apps = (await s.call({ type: 'list' })) as AppSnapshot[];
      // Wait until nothing we touched is still starting (health checks), unless --no-wait.
      if ((verb === 'start' || verb === 'restart') && !flags.has('--no-wait')) {
        const r = (await s.call({ type: 'resolve', target })) as { kind: string; id: string };
        const groups = (await s.call({ type: 'listGroups' })) as { id: string; appIds: string[] }[];
        const ids = r.kind === 'app' ? [r.id] : r.kind === 'group' ? (groups.find((g) => g.id === r.id)?.appIds ?? []) : apps.map((a) => a.id);
        const deadline = Date.now() + 200_000;
        while (apps.some((a) => ids.includes(a.id) && a.status === 'starting') && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 500));
          apps = (await s.call({ type: 'list' })) as AppSnapshot[];
        }
        if (apps.some((a) => ids.includes(a.id) && a.status !== 'running')) process.exitCode = 2;
      }
      out({ ok: true, apps }, () => printApps(apps));
      break;
    }
    case 'logs': {
      if (!target) fail('Usage: dl logs <app> [-f] [-n N]');
      const nIdx = args.indexOf('-n');
      const limit = nIdx >= 0 ? Number(args[nIdx + 1]) || 100 : 100;
      const app = await appId(s, target);
      const lines = (await s.call({ type: 'logs', id: app, limit })) as LogLine[];
      const print = (l: LogLine) => (json ? process.stdout.write(JSON.stringify(l) + '\n') : process.stdout.write(`${l.stream === 'system' ? '\x1b[36m' : l.stream === 'stderr' ? '\x1b[31m' : ''}${l.text}\x1b[0m\n`));
      lines.forEach(print);
      if (flags.has('-f')) {
        s.follow(app, print);
        return; // keep running until Ctrl+C
      }
      break;
    }
    case 'port': {
      if (!target) fail('Usage: dl port <app> [new-port]');
      const id = await appId(s, target);
      if (extra) await s.call({ type: 'setPort', id, port: Number(extra) });
      const a = ((await s.call({ type: 'list' })) as AppSnapshot[]).find((x) => x.id === id)!;
      out({ id, port: a.port, activePort: a.activePort }, () =>
        process.stdout.write(`${a.port}${a.activePort && a.activePort !== a.port ? ` (currently running on ${a.activePort})` : ''}\n`),
      );
      break;
    }
    case 'kill-port': {
      const pid = Number(extra);
      if (!target || !pid) fail('Usage: dl kill-port <app> <pid>');
      const id = await appId(s, target);
      if (!json && !(await ask(`Kill pid ${pid} (not started by Dev Launcher)? [y/N] `))) fail('Cancelled');
      await s.call({ type: 'killPortHolder', id, pid, confirmed: true });
      out({ ok: true }, () => process.stdout.write(`Killed ${pid}\n`));
      break;
    }
    case 'supervisor':
    case 'ping': {
      const p = (await s.call({ type: 'ping' })) as { mode: string; pid: number; version: string; startedAt: number };
      out(p, () =>
        process.stdout.write(
          `${p.mode === 'supervisor' ? 'Background supervisor (LaunchAgent)' : 'Running inside the Dev Launcher app'} · pid ${p.pid} · v${p.version} · up ${Math.round((Date.now() - p.startedAt) / 60000)} min\n`,
        ),
      );
      break;
    }
    default:
      fail(`Unknown command "${verb}". Try dl --help`);
  }
  s.close();
}

void main();
