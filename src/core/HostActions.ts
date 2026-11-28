import { execFile } from 'node:child_process';
import fs from 'node:fs';

/**
 * Desktop actions that don't need Electron (so the LaunchAgent supervisor can do them too).
 * Everything goes through /usr/bin/open or the login shell with arguments, never string-built shell commands.
 */
function run(file: string, args: string[], timeout = 10000): Promise<number> {
  return new Promise((resolve) => execFile(file, args, { timeout }, (err) => resolve(err ? ((err as { code?: number }).code ?? 1) : 0)));
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url);
}

export async function openUrl(url: string): Promise<void> {
  if (!isWebUrl(url)) throw new Error('Not a web URL');
  if ((await run('/usr/bin/open', [url])) !== 0) throw new Error(`Could not open ${url}`);
}

export async function reveal(dir: string): Promise<void> {
  if (!fs.existsSync(dir)) throw new Error(`Not found: ${dir}`);
  if ((await run('/usr/bin/open', [dir])) !== 0) throw new Error(`Could not open ${dir}`);
}

export async function openInEditor(dir: string): Promise<void> {
  // Editor CLIs live on the login-shell PATH; "$0" passes the folder safely.
  for (const cli of ['cursor', 'code', 'zed']) {
    if ((await run('/bin/zsh', ['-lc', `command -v ${cli} >/dev/null && ${cli} "$0"`, dir])) === 0) return;
  }
  for (const appName of ['Cursor', 'Visual Studio Code', 'Zed']) {
    if ((await run('/usr/bin/open', ['-a', appName, dir])) === 0) return;
  }
  throw new Error('No editor found (tried cursor, code, zed)');
}

export async function openInTerminal(dir: string): Promise<void> {
  if ((await run('/usr/bin/open', ['-a', 'Terminal', dir])) !== 0) throw new Error('Could not open Terminal');
}

/** Notification without Electron (used by the supervisor when no UI is connected). */
export async function osNotify(title: string, body: string): Promise<void> {
  const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 300);
  await run('/usr/bin/osascript', ['-e', `display notification "${q(body)}" with title "${q(title)}"`]);
}
