import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { nvmrcToRange, satisfies } from './semver';
import type { PackageManager } from './ProjectDetector';
import { detectPackageManager } from './ProjectDetector';

export interface ProjectInfo {
  git: { branch: string | null; dirty: number; ahead?: number } | null; // null = not a git repo
  packageManager: PackageManager | null;
  needsInstall: boolean;
  installReason: string | null;
  installCommand: string | null;
  node: { required: string | null; source: '.nvmrc' | 'engines' | null; actual: string | null; ok: boolean | null; note: string | null };
}

const GIT_CANDIDATES = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
const gitBin = () => GIT_CANDIDATES.find((g) => fs.existsSync(g)) ?? 'git';

function run(file: string, args: string[], cwd?: string, timeout = 5000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile(file, args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout) =>
      resolve({ ok: !err, out: stdout ?? '' }),
    ),
  );
}

/** Read-only git info. GIT_OPTIONAL_LOCKS=0 so `git status` never takes the index lock. */
export async function gitInfo(cwd: string): Promise<ProjectInfo['git']> {
  const git = gitBin();
  const inside = await run(git, ['rev-parse', '--is-inside-work-tree'], cwd);
  if (!inside.ok || inside.out.trim() !== 'true') return null;
  const [branch, status] = await Promise.all([
    run(git, ['symbolic-ref', '--short', '-q', 'HEAD'], cwd),
    run(git, ['status', '--porcelain=v1', '--branch'], cwd),
  ]);
  const lines = status.out.split('\n').filter(Boolean);
  const head = lines[0]?.startsWith('##') ? lines.shift()! : '';
  const ahead = /\[ahead (\d+)/.exec(head)?.[1];
  let name = branch.out.trim() || null;
  if (!name) name = (await run(git, ['rev-parse', '--short', 'HEAD'], cwd)).out.trim() || null; // detached
  return { branch: name, dirty: lines.length, ahead: ahead ? Number(ahead) : undefined };
}

const LOCKFILES: Record<PackageManager, string> = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', bun: 'bun.lock' };
const INSTALL: Record<PackageManager, string> = { npm: 'npm install', pnpm: 'pnpm install', yarn: 'yarn install', bun: 'bun install' };

export function installState(cwd: string): Pick<ProjectInfo, 'packageManager' | 'needsInstall' | 'installReason' | 'installCommand'> {
  if (!fs.existsSync(path.join(cwd, 'package.json'))) return { packageManager: null, needsInstall: false, installReason: null, installCommand: null };
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  } catch {
    /* broken package.json */
  }
  const files = new Set(fs.readdirSync(cwd));
  const pm = detectPackageManager(files, pkg);
  const base = { packageManager: pm, installCommand: INSTALL[pm] };
  const nm = path.join(cwd, 'node_modules');
  if (!fs.existsSync(nm)) return { ...base, needsInstall: true, installReason: 'node_modules is missing' };
  const lockName = pm === 'bun' && files.has('bun.lockb') ? 'bun.lockb' : LOCKFILES[pm];
  const lock = path.join(cwd, lockName);
  if (!fs.existsSync(lock)) return { ...base, needsInstall: false, installReason: null };
  // npm/pnpm/yarn/bun each leave a marker inside node_modules that is rewritten on install.
  const markers = ['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity'].map((m) => path.join(nm, m)).filter((m) => fs.existsSync(m));
  const installedAt = Math.max(...markers.map((m) => fs.statSync(m).mtimeMs), markers.length ? 0 : fs.statSync(nm).mtimeMs);
  const lockAt = fs.statSync(lock).mtimeMs;
  // 2s slack: installs write the lockfile and the marker within the same second or so.
  if (lockAt > installedAt + 2000) return { ...base, needsInstall: true, installReason: `${lockName} is newer than node_modules` };
  return { ...base, needsInstall: false, installReason: null };
}

export function requiredNode(cwd: string): { range: string | null; source: '.nvmrc' | 'engines' | null; note: string | null } {
  for (const f of ['.nvmrc', '.node-version']) {
    try {
      const body = fs.readFileSync(path.join(cwd, f), 'utf8');
      const range = nvmrcToRange(body);
      if (range) return { range, source: '.nvmrc', note: null };
      return { range: null, source: '.nvmrc', note: `${f} says "${body.trim()}" (alias, not checked)` };
    } catch {
      /* none */
    }
  }
  try {
    const engines = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).engines?.node;
    if (typeof engines === 'string') return { range: engines, source: 'engines', note: null };
  } catch {
    /* none */
  }
  return { range: null, source: null, note: null };
}

/** Node version the login shell resolves in that folder (cached per folder for a minute). */
const nodeCache = new Map<string, { at: number; v: string | null }>();
export async function loginShellNode(cwd: string, shell = '/bin/zsh'): Promise<string | null> {
  const hit = nodeCache.get(cwd);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const r = await run(shell, ['-lc', 'node -v'], cwd, 8000);
  const v = r.ok ? r.out.trim().split('\n').pop()!.trim() || null : null;
  nodeCache.set(cwd, { at: Date.now(), v });
  return v;
}

export async function projectInfo(cwd: string): Promise<ProjectInfo> {
  if (!fs.existsSync(cwd)) {
    return {
      git: null,
      packageManager: null,
      needsInstall: false,
      installReason: null,
      installCommand: null,
      node: { required: null, source: null, actual: null, ok: null, note: null },
    };
  }
  const [git, actual] = await Promise.all([gitInfo(cwd), loginShellNode(cwd)]);
  const req = requiredNode(cwd);
  return {
    git,
    ...installState(cwd),
    node: {
      required: req.range,
      source: req.source,
      actual,
      ok: req.range && actual ? satisfies(actual, req.range) : null,
      note: req.note ?? (req.range && !actual ? 'node not found in login shell' : null),
    },
  };
}
