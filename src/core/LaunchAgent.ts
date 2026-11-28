import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';

/**
 * User LaunchAgent for the background supervisor (~/Library/LaunchAgents, no admin rights).
 * The supervisor is the app's own Electron binary run as plain Node (ELECTRON_RUN_AS_NODE=1) on a bundled script,
 * so it doesn't depend on whichever node your shell has.
 */
export const LABEL = 'com.devlauncher.supervisor';

export interface AgentSpec {
  executable: string; // Electron binary (or node)
  script: string; // bundled supervisor script
  dataDir: string;
  logFile: string;
  pathEnv: string; // login-shell PATH captured at install time
  home?: string;
}

export interface SupervisorStatus {
  installed: boolean;
  plistPath: string;
  loaded: boolean;
  pid: number | null;
  reachable: boolean;
  /** Executable/script the plist points at no longer exist (e.g. project moved). */
  stale: boolean;
}

export function plistPath(home = os.homedir()): string {
  return path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildPlist(spec: AgentSpec): string {
  const args = [spec.executable, spec.script, '--data-dir', spec.dataDir];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    <string>1</string>
    <key>PATH</key>
    <string>${xml(spec.pathEnv)}</string>
    <key>HOME</key>
    <string>${xml(spec.home ?? os.homedir())}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart if it crashes, but not after a clean stop. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

/** Pull ProgramArguments back out of a plist we wrote. */
export function plistProgramArgs(text: string): string[] {
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '';
  return [...arr.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
    m[1].replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&'),
  );
}

function launchctl(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile('/bin/launchctl', args, { timeout: 15000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
    ),
  );
}

const domain = () => `gui/${process.getuid?.() ?? 501}`;

export function socketReachable(socketPath: string, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath);
    const t = setTimeout(() => (s.destroy(), resolve(false)), timeoutMs);
    s.once('connect', () => (clearTimeout(t), s.destroy(), resolve(true)));
    s.once('error', () => (clearTimeout(t), resolve(false)));
  });
}

export async function status(socketPath: string): Promise<SupervisorStatus> {
  const p = plistPath();
  const installed = fs.existsSync(p);
  const r = await launchctl(['print', `${domain()}/${LABEL}`]);
  const loaded = r.code === 0;
  const pid = loaded ? Number(/\bpid = (\d+)/.exec(r.out)?.[1]) || null : null;
  let stale = false;
  if (installed) {
    const args = plistProgramArgs(fs.readFileSync(p, 'utf8'));
    stale = !(args[0] && fs.existsSync(args[0]) && args[1] && fs.existsSync(args[1]));
  }
  return { installed, plistPath: p, loaded, pid, reachable: await socketReachable(socketPath), stale };
}

/** Write the plist and load it. Waits until the supervisor's socket answers. */
export async function install(spec: AgentSpec, socketPath: string, waitMs = 15000): Promise<SupervisorStatus> {
  for (const f of [spec.executable, spec.script]) if (!fs.existsSync(f)) throw new Error(`Missing ${f}`);
  const p = plistPath(spec.home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.mkdirSync(path.dirname(spec.logFile), { recursive: true });
  await launchctl(['bootout', `${domain()}/${LABEL}`]); // replace an older one, if any
  fs.writeFileSync(p, buildPlist(spec), { mode: 0o644 });
  const r = await launchctl(['bootstrap', domain(), p]);
  if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${r.out.trim()}`);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await socketReachable(socketPath)) return status(socketPath);
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`Supervisor did not open its socket within ${waitMs / 1000}s; see ${spec.logFile}`);
}

/** Stop (the supervisor stops the apps it spawned on SIGTERM) and remove the plist. */
export async function uninstall(socketPath: string, waitMs = 15000): Promise<void> {
  await launchctl(['bootout', `${domain()}/${LABEL}`]);
  const p = plistPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && (await socketReachable(socketPath))) await new Promise((res) => setTimeout(res, 250));
}

/** Restart a running supervisor (e.g. after updating Dev Launcher). */
export async function restart(): Promise<void> {
  await launchctl(['kickstart', '-k', `${domain()}/${LABEL}`]);
}
