import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, McpConfig } from './types';
import { normalizeApp } from './RegistryStore';
import { parseEnvFile } from './template';
import { findIcon } from './icons';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export type Framework = 'next' | 'vite' | 'nuxt' | 'astro' | 'sveltekit' | 'remix' | 'cra' | 'express' | 'fastify' | 'hono' | 'node' | 'unknown';

export interface Detection {
  name: string;
  id: string;
  packageManager: PackageManager;
  framework: Framework;
  scripts: Record<string, string>;
  /** Script we suggest running. */
  script: string | null;
  command: string;
  /** How the port is passed: a CLI flag (already in command) or only the PORT env var. */
  portVia: 'flag' | 'env';
  port: number;
  envKeys: string[];
  /** Env keys that look like secrets (KEY, TOKEN, SECRET, PASSWORD…). */
  likelySecrets: string[];
  envFile: string | null;
  icon: string | null;
  mcp: McpConfig | null;
  notes: string[];
  app: AppConfig;
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

export function detectPackageManager(files: Set<string>, pkg: Record<string, unknown>): PackageManager {
  const declared = String(pkg.packageManager ?? '');
  if (declared.startsWith('pnpm')) return 'pnpm';
  if (declared.startsWith('yarn')) return 'yarn';
  if (declared.startsWith('bun')) return 'bun';
  if (files.has('pnpm-lock.yaml')) return 'pnpm';
  if (files.has('yarn.lock')) return 'yarn';
  if (files.has('bun.lockb') || files.has('bun.lock')) return 'bun';
  return 'npm';
}

export function detectFramework(deps: Record<string, string>, scripts: Record<string, string>): Framework {
  const has = (d: string) => d in deps;
  const s = Object.values(scripts).join(' ');
  if (has('next')) return 'next';
  if (has('nuxt')) return 'nuxt';
  if (has('astro')) return 'astro';
  if (has('@sveltejs/kit')) return 'sveltekit';
  if (has('@remix-run/dev') || has('@react-router/dev')) return 'remix';
  if (has('react-scripts')) return 'cra';
  if (has('vite') && /\bvite\b/.test(s)) return 'vite';
  if (has('fastify')) return 'fastify';
  if (has('express')) return 'express';
  if (has('hono')) return 'hono';
  if (has('vite')) return 'vite';
  return Object.keys(scripts).length ? 'node' : 'unknown';
}

/** CLI flag to append for frameworks whose dev server takes a port flag. null = use PORT env var only. */
export function portFlag(framework: Framework, script: string): string | null {
  if (!/\b(next|vite|nuxt|nuxi|astro|remix|react-router)\b/.test(script)) return null;
  switch (framework) {
    case 'next':
      return '-p {port}';
    case 'vite':
    case 'sveltekit':
    case 'remix':
      return '--port {port} --strictPort';
    case 'nuxt':
    case 'astro':
      return '--port {port}';
    default:
      return null;
  }
}

export function defaultPort(framework: Framework): number {
  return { vite: 5173, sveltekit: 5173, remix: 5173, astro: 4321, nuxt: 3000, next: 3000, cra: 3000 }[framework as string] ?? 3000;
}

export function runCommand(pm: PackageManager, script: string, flag: string | null): string {
  const base = pm === 'npm' ? `npm run ${script}` : pm === 'yarn' ? `yarn ${script}` : `${pm} run ${script}`;
  if (!flag) return base;
  return pm === 'npm' ? `${base} -- ${flag}` : `${base} ${flag}`;
}

// Whole underscore-separated words only, so ASTRO_TOOL_KEYWORDS is not a secret but OPENAI_API_KEY is.
const SECRETISH = /(^|_)(KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PRIVATE|CREDENTIALS?|AUTH|DSN)(_|$)/i;

function findMcp(dir: string, pm: PackageManager, scripts: Record<string, string>, deps: Record<string, string>): McpConfig | null {
  // 1) A checked-in .mcp.json that points into this folder.
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    for (const [name, e] of Object.entries<Record<string, unknown>>(j.mcpServers ?? {})) {
      if (e.url) return { name, transport: 'http', url: String(e.url) };
      if (e.command) return { name, transport: 'stdio', command: String(e.command), args: (e.args as string[]) ?? [] };
    }
  } catch {
    /* none */
  }
  if (!('@modelcontextprotocol/sdk' in deps)) return null;
  // 2) An "mcp" script.
  const scriptName = Object.keys(scripts).find((k) => /^mcp(:|$)/.test(k));
  if (scriptName) {
    const body = scripts[scriptName];
    return {
      name: slugify(path.basename(dir)),
      transport: /http|sse/i.test(body) ? 'http' : 'stdio',
      command: pm === 'npm' ? 'npm' : pm,
      args: pm === 'npm' ? ['--silent', '--prefix', dir, 'run', scriptName] : ['--dir', dir, 'run', scriptName],
    };
  }
  return null;
}

export function detectProject(dir: string, takenIds: Set<string> = new Set(), takenPorts: Set<number> = new Set()): Detection {
  const st = fs.statSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const files = new Set(fs.readdirSync(dir));
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    /* not a node project */
  }
  const notes: string[] = [];
  if (!files.has('package.json')) notes.push('No package.json found; set the command by hand.');
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  const deps = { ...((pkg.dependencies ?? {}) as Record<string, string>), ...((pkg.devDependencies ?? {}) as Record<string, string>) };
  const pm = detectPackageManager(files, pkg);
  const framework = detectFramework(deps, scripts);
  const script = ['dev', 'start', 'serve', 'develop'].find((s) => s in scripts) ?? null;
  const flag = script ? portFlag(framework, scripts[script]) : null;
  const command = script ? runCommand(pm, script, flag) : 'npm run dev';
  if (script && !flag) notes.push(`Port is passed as the PORT env var. Make sure "${script}" reads process.env.PORT.`);

  let port = defaultPort(framework);
  while (takenPorts.has(port)) port++;

  // Env keys: names only. Values are never returned.
  let envKeys: string[] = [];
  let envFile: string | null = null;
  for (const f of ['.env.local', '.env', '.env.development', '.env.example']) {
    if (!files.has(f)) continue;
    const keys = Object.keys(parseEnvFile(fs.readFileSync(path.join(dir, f), 'utf8')));
    envKeys = [...new Set([...envKeys, ...keys])];
    if (!envFile && f !== '.env.example') envFile = path.join(dir, f);
  }
  envKeys = envKeys.filter((k) => k !== 'PORT');
  const likelySecrets = envKeys.filter((k) => SECRETISH.test(k));

  const rawName = String(pkg.name ?? path.basename(dir)).replace(/^@[^/]+\//, '');
  const name = rawName.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  let id = slugify(rawName);
  for (let i = 2; takenIds.has(id); i++) id = `${slugify(rawName)}-${i}`;

  const icon = findIcon(dir);
  const mcp = findMcp(dir, pm, scripts, deps);
  if (!fs.existsSync(path.join(dir, 'node_modules')) && files.has('package.json')) notes.push('node_modules is missing; run install before starting.');

  const app = normalizeApp({
    id,
    name,
    cwd: dir,
    command,
    port,
    icon,
    // Apps that load their own .env (dotenv, Next, Vite) don't need envFile; leave it off by default.
    envFile: null,
    secretKeys: [],
    healthTimeoutSec: framework === 'next' ? 120 : 60,
    hostname: `${id}.localhost`,
    mcp,
  });

  return { name, id, packageManager: pm, framework, scripts, script, command, portVia: flag ? 'flag' : 'env', port, envKeys, likelySecrets, envFile, icon, mcp, notes, app };
}
